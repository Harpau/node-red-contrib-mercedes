'use strict';

const crypto = require('node:crypto');
const { CommandError, TemporaryError } = require('./errors');
const { LastKnown, isTemporary } = require('./last-known');
const { encodeClientMessage, root } = require('./proto');
const { wallClock, programMaxSoc, selectedProgram } = require('./vehicle-state');
const { targetTemperatures } = require('./vehicle-details');

/**
 * Befehle an das Fahrzeug: Laden, Klima, Verriegeln und Schließen, Lichtsignal und
 * Alarmanlage. Befehle, die eine PIN verlangen (Entriegeln, Öffnen), gibt es hier nicht.
 *
 * Ein Befehl geht als `commandRequest` über den WebSocket. Der Server meldet den
 * Fortschritt mit Statusnachrichten (INITIATION, ENQUEUED, PROCESSING, ...), bis
 * der Befehl mit FINISHED oder FAILED endet. Die Auswahl der Befehlsvariante je
 * Fahrzeug folgt mbapi2020.
 */

// Namen der Ladeprogramme und ihr Wert im Befehl
const CHARGE_PROGRAMS = { DEFAULT: 0, INSTANT: 1, HOME: 2, WORK: 3 };
// Start- und Stoppart der Vorklimatisierung
const PRECOND_TYPE = { UNKNOWN: 0, IMMEDIATE: 1, DEPARTURE: 2, NOW: 3 };
// Fahrzeuge mit diesen Head-Units starten und stoppen die Vorklimatisierung immer als "jetzt".
const ALWAYS_NOW_HEAD_UNITS = new Set(['NTG7', 'GEN20XI2', 'GEN20XI3', 'GEN20XMAXI2']);
// Die übrigen bekommen wie in der App eine Abfahrtszeit eine Viertelstunde voraus.
const DEPARTURE_LEAD_MINUTES = 15;

const FINAL_STATES = new Set(['FINISHED', 'FAILED']);
// So lange gelten die Fähigkeiten eines Fahrzeugs ohne neue Abfrage.
const CAPABILITY_MAX_AGE_MS = 10 * 60_000;
// So viele Befehle dürfen je Fahrzeug höchstens warten, und so lange jeder von ihnen. Danach
// wird er verworfen, damit das Fahrzeug nicht viel später noch etwas Überholtes ausführt.
const QUEUE_LIMIT = 10;
const QUEUE_WAIT_MS = 5 * 60_000;
// So lange zählt ein bestätigter Wert mehr als der gemeldete Fahrzeugzustand, der ihm oft
// etwas hinterherhinkt.
const CONFIRMED_VALID_MS = 30_000;
// Von so vielen beendeten Befehlen bleibt die Vorgangsnummer des Servers bekannt.
const ENDED_LIMIT = 50;
const DEFAULT_MAX_SOC_RANGE = { min: 50, max: 100, step: 10 };
// Ohne Angabe des Fahrzeugs nimmt charging_configure jede ganze Zahl, wie in mbapi2020.
const CHARGING_CONFIGURE_MAX_SOC_RANGE = { min: 0, max: 100, step: 1 };

// Zahlenwerte der festen Auswahlwerte in den Befehlsnachrichten, aus dem Schema gelesen
const CommandRequest = root.lookupType('proto.CommandRequest');
function commandEnum(command, ...fields) {
  let type = CommandRequest.fields[command].resolvedType;
  for (const field of fields) type = type.fields[field].resolvedType;
  return type.values;
}
const CHARGING_ACTION = commandEnum('charging_configure', 'action');
const TEMPERATURE_ZONE = commandEnum('temperature_configure', 'temperature_points', 'zone');
const DEPARTURE_MODE = commandEnum('zev_precondition_configure', 'departure_time_mode');
const SIGNAL = {
  horn: commandEnum('sigpos_start', 'horn_type'),
  light: commandEnum('sigpos_start', 'light_type'),
  type: commandEnum('sigpos_start', 'sigpos_type'),
};

// Temperaturzonen in der Reihenfolge, in der der Befehl sie erwartet
const TEMPERATURE_ZONES = [
  'FRONT_LEFT',
  'FRONT_CENTER',
  'FRONT_RIGHT',
  'REAR_LEFT',
  'REAR_CENTER',
  'REAR_RIGHT',
  'REAR_2_LEFT',
  'REAR_2_CENTER',
  'REAR_2_RIGHT',
];
// Ohne Angabe des Fahrzeugs gelten die vier Eckzonen, wie in mbapi2020.
const DEFAULT_TEMPERATURE_ZONES = ['FRONT_LEFT', 'FRONT_RIGHT', 'REAR_LEFT', 'REAR_RIGHT'];
const DEFAULT_TEMPERATURE_RANGE = { min: 16, max: 28 };
// Sitze der Vorklimatisierung: Name hier → Feld im Befehl und Parameter in den Fähigkeiten
const SEATS = {
  frontLeft: { field: 'front_left', parameter: 'FRONT_LEFT_SEAT' },
  frontRight: { field: 'front_right', parameter: 'FRONT_RIGHT_SEAT' },
  rearLeft: { field: 'rear_left', parameter: 'REAR_LEFT_SEAT' },
  rearRight: { field: 'rear_right', parameter: 'REAR_RIGHT_SEAT' },
};
const DEFAULT_SIGNAL_SECONDS = 8;
const DEFAULT_ALARM_SECONDS = 30;
const MAX_ALARM_SECONDS = 300;

/**
 * Befehle ohne Parameter: benötigte Fähigkeit, Feld der Befehlsnachricht und ihr Inhalt.
 * `chargingStop` ist nur aus dem Schema abgeleitet; mbapi2020 setzt ihn nicht um.
 */
const SIMPLE_COMMANDS = {
  lock: { capability: 'DOORS_LOCK', field: 'doors_lock', payload: { doors: [] }, purpose: 'zum Verriegeln' },
  windowsClose: { capability: 'WINDOWS_CLOSE', field: 'windows_close', purpose: 'zum Schließen der Fenster' },
  sunroofClose: { capability: 'SUNROOF_CLOSE', field: 'sunroof_close', purpose: 'zum Schließen des Schiebedachs' },
  alarmStop: { capability: 'THEFTALARM_STOP', field: 'theftalarm_stop', purpose: 'zum Stoppen des Alarms' },
  batteryConditioningStart: {
    capability: 'HVBATTERY_START_CONDITIONING',
    field: 'hv_battery_start_conditioning',
    purpose: 'zum Vorkonditionieren der Batterie',
  },
  batteryConditioningStop: {
    capability: 'HVBATTERY_STOP_CONDITIONING',
    field: 'hv_battery_stop_conditioning',
    purpose: 'zum Beenden der Batterie-Vorkonditionierung',
  },
  chargingStop: {
    capability: 'STOP_CHARGING',
    field: 'charging_configure',
    payload: { action: CHARGING_ACTION.STOP },
    purpose: 'zum Stoppen des Ladevorgangs',
  },
};

// Schutzfunktionen der Alarmanlage: einschalten (select) und ausschalten (deselect)
const PROTECTIONS = {
  interiorProtection: { on: 'THEFTALARM_SELECT_INTERIOR', off: 'THEFTALARM_DESELECT_INTERIOR', text: 'den Innenraumschutz' },
  towProtection: { on: 'THEFTALARM_SELECT_TOW', off: 'THEFTALARM_DESELECT_TOW', text: 'den Abschleppschutz' },
};

/** Welche Fähigkeit des Fahrzeugs jeder Befehl braucht. `has` prüft eine Fähigkeit. */
const REQUIREMENTS = {
  maxSoc: (has) => has('CHARGING_CONFIGURE') || has('CHARGE_PROGRAM_CONFIGURE') || has('BATTERY_MAX_SOC_CONFIGURE'),
  chargeProgram: (has) => has('CHARGE_PROGRAM_CONFIGURE'),
  chargingStop: (has) => has('STOP_CHARGING'),
  batteryConditioningStart: (has) => has('HVBATTERY_START_CONDITIONING'),
  batteryConditioningStop: (has) => has('HVBATTERY_STOP_CONDITIONING'),
  preconditioningStart: (has) => has('ZEV_PRECONDITIONING_START'),
  preconditioningStop: (has) => has('ZEV_PRECONDITIONING_STOP'),
  temperature: (has) => has('TEMPERATURE_CONFIGURE'),
  preconditioningSeats: (has) => has('ZEV_PRECONDITION_CONFIGURE_SEATS'),
  departureTime: (has) => has('ZEV_PRECONDITION_CONFIGURE'),
  lock: (has) => has('DOORS_LOCK'),
  windowsClose: (has) => has('WINDOWS_CLOSE'),
  sunroofClose: (has) => has('SUNROOF_CLOSE'),
  flashLights: (has) => has('SIGPOS_START'),
  alarmStart: (has) => has('THEFTALARM_START'),
  alarmStop: (has) => has('THEFTALARM_STOP'),
  interiorProtection: (has) => has(PROTECTIONS.interiorProtection.on) || has(PROTECTIONS.interiorProtection.off),
  towProtection: (has) => has(PROTECTIONS.towProtection.on) || has(PROTECTIONS.towProtection.off),
};

const COMMAND_NAMES = Object.keys(REQUIREMENTS);

/** 'HOME_CHARGEPROGRAM' und 'home' werden zu 'HOME'. */
function normalizeProgram(program) {
  return String(program ?? '')
    .trim()
    .toUpperCase()
    .replace(/_?CHARGE_?PROGRAM$/, '');
}

/** Liest einen Parameter eines Befehls aus den Fähigkeiten des Fahrzeugs. */
function findParameter(command, name) {
  return (command?.parameters ?? []).find((parameter) => parameter.parameterName === name) ?? null;
}

/** Ob ein Parameter den Wert annimmt; manche lassen sich nur einschalten oder nur ausschalten. */
function allowsBool(parameter, value) {
  return parameter?.allowedBools !== (value ? 'ONLY_FALSE' : 'ONLY_TRUE');
}

/** 'FRONT_LEFT' → 'frontLeft', 'REAR_2_LEFT' → 'rear2Left' */
const zoneKey = (zone) => zone.toLowerCase().replace(/_(\w)/g, (match, letter) => letter.toUpperCase());

const ZONE_BY_SPELLING = new Map(TEMPERATURE_ZONES.map((zone) => [zone.replace(/_/g, '').toLowerCase(), zone]));
/** Nimmt 'frontLeft', 'front_left' und 'FRONT_LEFT' an; unbekannte Zonen ergeben null. */
function normalizeZone(zone) {
  return ZONE_BY_SPELLING.get(String(zone ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase()) ?? null;
}

/** Ja/Nein aus true/false, 'on'/'off', 'an'/'aus', 1/0; alles andere ergibt undefined. */
function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (['true', 'on', 'an', 'ein', '1', 'yes', 'ja'].includes(text)) return true;
  if (['false', 'off', 'aus', '0', 'no', 'nein'].includes(text)) return false;
  return undefined;
}

/** Zahl aus einer Zahl oder einem Zahlentext; sonst NaN. */
const toNumber = (value) =>
  typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;

const isBlank = (value) => value === undefined || value === null || value === '';

const cancelled = () => new CommandError('Der Befehl wurde abgebrochen, bevor er gesendet war.', { code: 'CANCELLED' });

function isActive(attribute) {
  if (!attribute || attribute.status !== 'VALID') return false;
  const { value } = attribute;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;
  return typeof value === 'string' && /(^|_)ACTIVE$/.test(value) && !/INACTIVE$/.test(value);
}

class Commands {
  /**
   * @param {object} options
   * @param {import('./rest').RestClient} options.rest
   * @param {import('./socket').MercedesSocket} options.socket
   * @param {Map<string, import('./vehicle-state').VehicleState>} options.vehicles
   * @param {(event: object) => void} [options.onStatus] wird bei jeder Statusmeldung aufgerufen
   * @param {string} [options.timeZone] Zeitzone des Fahrzeugs (für die Abfahrtszeit)
   * @param {number} [options.timeoutMs] Wartezeit auf die Bestätigung eines Befehls
   * @param {number} [options.stateWaitMs] Wartezeit auf den Fahrzeugzustand, wenn ein Befehl ihn braucht
   * @param {import('./last-known').LastKnown} [options.lastKnown] hält die Fähigkeiten der Fahrzeuge vor
   * @param {number} [options.capabilityMaxAgeMs] so lange gelten die Fähigkeiten ohne neue Abfrage
   * @param {number} [options.queueLimit] so viele Befehle dürfen je Fahrzeug höchstens warten
   * @param {number} [options.queueWaitMs] so lange darf ein Befehl höchstens warten
   * @param {number} [options.confirmedValidMs] so lange zählt ein bestätigter Wert mehr als der gemeldete
   */
  constructor({
    rest,
    socket,
    vehicles,
    onStatus = () => {},
    timeZone,
    timeoutMs = 120_000,
    holdMs = 180_000,
    stateWaitMs = 15_000,
    connectTimeoutMs = 20_000,
    lastKnown = new LastKnown(),
    capabilityMaxAgeMs = CAPABILITY_MAX_AGE_MS,
    queueLimit = QUEUE_LIMIT,
    queueWaitMs = QUEUE_WAIT_MS,
    confirmedValidMs = CONFIRMED_VALID_MS,
  }) {
    this._rest = rest;
    this._socket = socket;
    this._vehicles = vehicles;
    this._onStatus = onStatus;
    this._timeZone = timeZone;
    this._timeoutMs = timeoutMs;
    this._holdMs = holdMs;
    this._stateWaitMs = stateWaitMs;
    this._connectTimeoutMs = connectTimeoutMs;

    this._known = lastKnown;
    this._capabilityMaxAgeMs = capabilityMaxAgeMs;
    this._pending = new Map();
    /** Zahl der laufenden Befehle an alle Fahrzeuge, auch der noch nicht gesendeten */
    this._active = 0;
    this._queueLimit = queueLimit;
    this._queueWaitMs = queueWaitMs;
    /** @type {Map<string, {signal?: AbortSignal, waiting: object[]}>} Fahrzeuge, an die gerade ein Befehl läuft */
    this._queues = new Map();
    /** @type {Map<string, Map<string, {time: number, value: any}>>} zuletzt bestätigte Werte je Fahrzeug */
    this._confirmed = new Map();
    this._confirmedValidMs = confirmedValidMs;
    /** @type {Set<number|string>} Vorgangsnummern beendeter Befehle, siehe `_findPending` */
    this._ended = new Set();
  }

  /**
   * Was das Fahrzeug an Befehlen annimmt. Das Ergebnis gilt zehn Minuten, danach wird
   * neu abgefragt. Antwortet der Server dann vorübergehend nicht, gilt der zuletzt
   * bekannte Stand weiter (`stale`), damit eine Störung dieser Abfrage keinen Befehl
   * verhindert.
   * @param {string} vin
   * @param {{needExtras?: boolean}} [options] `needExtras: true`, wenn der Befehl von Head-Unit
   *        oder Startart abhängt: Fehlen diese Angaben nur wegen einer Störung, wird neu
   *        abgefragt, auch innerhalb der zehn Minuten.
   * @returns {Promise<{commands: Map<string, object>, precondNow: boolean, headUnitType: string|null,
   *          updatedAt: number, stale: boolean}>} `updatedAt` ist der Zeitpunkt der Abfrage
   */
  async capabilities(vin, { needExtras = false } = {}) {
    const { value, time, stale } = await this._known.get(
      `capabilities:${vin}`,
      (previous) => this._fetchCapabilities(vin, previous),
      {
        maxAgeMs: this._capabilityMaxAgeMs,
        label: 'die Fähigkeiten des Fahrzeugs',
        accept: (known) => !needExtras || known.extrasMissing !== true,
      },
    );
    const commands = new Map();
    for (const command of value.commands) commands.set(command.commandName, command);
    return { commands, precondNow: value.precondNow, headUnitType: value.headUnitType, updatedAt: time, stale };
  }

  /** Fragt die Fähigkeiten ab; das Ergebnis lässt sich als JSON speichern. */
  async _fetchCapabilities(vin, previous) {
    const [commandCapabilities, vehicleCapabilities] = await Promise.all([
      this._rest.getCommandCapabilities(vin),
      // Manche Fahrzeuge beantworten diese Abfrage stets mit einem Fehler; dann fehlen nur
      // die Zusatzangaben (null). Ist der Server nur gerade gestört, bleiben die bisherigen;
      // ohne bisherige sind sie unbekannt (extrasMissing).
      this._rest.getCapabilities(vin).catch((error) => (isTemporary(error) ? undefined : null)),
    ]);
    // Eine Antwort ohne Befehlsliste ist keine Auskunft des Fahrzeugs, sondern eine Störung.
    if (!Array.isArray(commandCapabilities?.commands)) {
      throw new TemporaryError('Die Antwort auf die Abfrage der Fähigkeiten enthält keine Befehlsliste');
    }
    const extras =
      vehicleCapabilities === undefined
        ? (previous ?? { extrasMissing: true })
        : {
            precondNow: vehicleCapabilities?.features?.precondNow === true,
            headUnitType: vehicleCapabilities?.vehicle?.headUnitType ?? null,
          };
    return {
      commands: commandCapabilities.commands,
      precondNow: extras?.precondNow === true,
      headUnitType: extras?.headUnitType ?? null,
      ...(extras?.extrasMissing === true ? { extrasMissing: true } : {}),
    };
  }

  /** Verwirft die vorgehaltenen Fähigkeiten, etwa nachdem der Server eine Änderung gemeldet hat. */
  invalidate(vin) {
    this._known.invalidate(`capabilities:${vin}`);
  }

  /** Namen der hier umgesetzten Befehle, die das Fahrzeug annimmt. */
  async available(vin) {
    const { commands } = await this.capabilities(vin);
    const has = (name) => commands.get(name)?.isAvailable === true;
    return COMMAND_NAMES.filter((name) => REQUIREMENTS[name](has));
  }

  /**
   * Die Befehle, die das Fahrzeug annimmt, samt den Werten, die es dafür nennt. Damit
   * bietet der Editor des Befehls-Nodes nur an, was das Fahrzeug unterstützt.
   * `updatedAt` und `stale` sagen, von wann die Angaben sind und ob die neue Abfrage
   * gerade gescheitert ist.
   */
  async describe(vin) {
    const { commands, updatedAt, stale } = await this.capabilities(vin);
    const has = (name) => commands.get(name)?.isAvailable === true;
    const available = COMMAND_NAMES.filter((name) => REQUIREMENTS[name](has));
    const options = {};

    if (available.includes('maxSoc')) {
      // Der Bereich des Befehls, der ohne genanntes Ladeprogramm gesendet wird
      options.maxSoc = this._maxSocRange(commands, this._maxSocField(commands, false), this._vehicles.get(vin));
    }
    if (available.includes('chargeProgram')) {
      const program = commands.get('CHARGE_PROGRAM_CONFIGURE');
      options.chargePrograms = this._allowedPrograms(commands);
      // Mit genanntem Ladeprogramm geht charge_program_configure hinaus, oft mit anderem Bereich.
      options.programMaxSoc = this._maxSocRange(commands, 'charge_program_configure', this._vehicles.get(vin));
      options.autoUnlock = findParameter(program, 'AUTO_UNLOCK') !== null;
    }
    if (available.includes('temperature')) {
      options.temperature = {
        ...this._temperatureRange(commands),
        zones: this._temperatureZones(commands).map(zoneKey),
      };
    }
    if (available.includes('preconditioningSeats')) {
      const seats = commands.get('ZEV_PRECONDITION_CONFIGURE_SEATS');
      options.seats = Object.fromEntries(
        Object.entries(SEATS).map(([name, { parameter }]) => [name, findParameter(seats, parameter)?.allowedBools ?? 'TRUE_AND_FALSE']),
      );
      // Manche Fahrzeuge nehmen nur bestimmte Kombinationen an, etwa ONLY_DRIVER_OR_ALL_SEATS.
      if (seats.capabilityInformation?.length > 0) options.seatsRule = [...seats.capabilityInformation];
    }
    if (available.includes('flashLights')) {
      options.flashLights = { maxSeconds: this._signalSeconds(commands) };
    }
    for (const [name, protection] of Object.entries(PROTECTIONS)) {
      if (available.includes(name)) options[name] = { on: has(protection.on), off: has(protection.off) };
    }
    return { commands: available, options, updatedAt, stale };
  }

  /**
   * Führt einen Befehl anhand seines Namens aus. Je Fahrzeug läuft immer nur einer; weitere
   * warten und folgen in der Reihenfolge ihres Aufrufs, auch wenn ein früherer scheitert.
   * @param {string} vin
   * @param {string} name einer der Namen aus `COMMAND_NAMES`
   * @param {object} [params] je nach Befehl: `maxSoc` {value, program}; `chargeProgram`
   *        {program, maxSoc, autoUnlock}; `temperature` {temperature}; `preconditioningSeats`
   *        {seats}; `departureTime` {time}; `flashLights` und `alarmStart` {duration};
   *        `interiorProtection` und `towProtection` {enabled}
   * @param {object} [options]
   * @param {AbortSignal} [options.signal] bricht den Befehl ab, solange er nicht gesendet ist
   * @param {() => void} [options.onWaiting] wird aufgerufen, wenn der Befehl warten muss
   * @param {() => void} [options.onStart] wird aufgerufen, sobald er an der Reihe ist
   */
  async execute(vin, name, params = {}, { signal, onWaiting, onStart } = {}) {
    if (!vin) throw new CommandError('Für einen Befehl wird die VIN des Fahrzeugs benötigt.', { code: 'INVALID' });
    await this._acquire(vin, { signal, onWaiting });
    try {
      onStart?.();
      return await this._dispatch(vin, name, params);
    } finally {
      this._release(vin);
    }
  }

  /** Wartet, bis kein anderer Befehl an dieses Fahrzeug mehr läuft. */
  _acquire(vin, { signal, onWaiting }) {
    if (signal?.aborted) return Promise.reject(cancelled());
    const queue = this._queues.get(vin);
    if (!queue) {
      this._queues.set(vin, { signal, waiting: [] });
      return Promise.resolve();
    }
    if (queue.waiting.length >= this._queueLimit) {
      return Promise.reject(
        new CommandError(`Für dieses Fahrzeug warten bereits ${this._queueLimit} Befehle; dieser wurde nicht gesendet.`, {
          code: 'BUSY',
        }),
      );
    }
    onWaiting?.();
    return new Promise((resolve, reject) => {
      const entry = {
        start: () => {
          settle();
          queue.signal = signal;
          resolve();
        },
      };
      const giveUp = (error) => {
        settle();
        queue.waiting.splice(queue.waiting.indexOf(entry), 1);
        reject(error);
      };
      const onAbort = () => giveUp(cancelled());
      const timer = setTimeout(() => {
        const seconds = Math.round(this._queueWaitMs / 1000);
        giveUp(
          new CommandError(`Der Befehl hat ${seconds} s auf frühere Befehle gewartet und wurde nicht gesendet.`, {
            code: 'BUSY',
          }),
        );
      }, this._queueWaitMs);
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.waiting.push(entry);
    });
  }

  /** Gibt das Fahrzeug für den nächsten wartenden Befehl frei. */
  _release(vin) {
    const next = this._queues.get(vin).waiting.shift();
    if (next) next.start();
    else this._queues.delete(vin);
  }

  _dispatch(vin, name, params) {
    switch (name) {
      case 'maxSoc':
        return this.setMaxSoc(vin, params.value, { program: params.program });
      case 'chargeProgram':
        return this.selectChargeProgram(vin, params.program, { maxSoc: params.maxSoc, autoUnlock: params.autoUnlock });
      case 'preconditioningStart':
        return this.startPreconditioning(vin);
      case 'preconditioningStop':
        return this.stopPreconditioning(vin);
      case 'temperature':
        return this.setTemperature(vin, params.temperature);
      case 'preconditioningSeats':
        return this.configureSeats(vin, params.seats);
      case 'departureTime':
        return this.setDepartureTime(vin, params.time);
      case 'flashLights':
        return this.flashLights(vin, { duration: params.duration });
      case 'alarmStart':
        return this.startAlarm(vin, { duration: params.duration });
      case 'interiorProtection':
      case 'towProtection':
        return this.setProtection(vin, name, params.enabled);
      default:
        if (Object.hasOwn(SIMPLE_COMMANDS, name)) return this.simple(vin, name);
        return Promise.reject(
          new CommandError(`Unbekannter Befehl "${name}". Möglich: ${COMMAND_NAMES.join(', ')}`, { code: 'INVALID' }),
        );
    }
  }

  /**
   * Setzt die Ladegrenze. Ohne `program` gilt das gerade gewählte Ladeprogramm,
   * damit der Befehl das Fahrzeug nicht auf ein anderes Programm umstellt.
   *
   * Anders als mbapi2020 geht ein genanntes Programm nie stillschweigend verloren:
   * `charging_configure` überträgt keines, deshalb nimmt der Befehl dann
   * `charge_program_configure` oder bricht ab, wenn das Fahrzeug das nicht anbietet.
   */
  setMaxSoc(vin, maxSoc, { program } = {}) {
    return this._run(vin, 'maxSoc', async () => {
      const { commands } = await this.capabilities(vin);
      const has = (name) => commands.get(name)?.isAvailable === true;
      if (!has('CHARGING_CONFIGURE') && !has('CHARGE_PROGRAM_CONFIGURE') && !has('BATTERY_MAX_SOC_CONFIGURE')) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl für die Ladegrenze an.', { code: 'UNSUPPORTED' });
      }
      const named = !isBlank(program);
      const field = this._maxSocField(commands, named);
      if (field === 'charging_configure' && named) {
        throw new CommandError(
          'Das Fahrzeug nimmt keine Ladegrenze für ein bestimmtes Ladeprogramm an. Bitte das Ladeprogramm weglassen.',
          { code: 'UNSUPPORTED' },
        );
      }
      const value = this._checkMaxSoc(maxSoc, this._maxSocRange(commands, field, this._vehicles.get(vin)));

      if (field === 'charging_configure') {
        // Der Befehl nennt kein Programm; die Grenze gilt für das gewählte, sofern es bekannt ist.
        const selected = this._recentlyConfirmed(vin, 'program') ?? selectedProgram(this._vehicles.get(vin));
        return {
          field,
          payload: { max_soc: { value } },
          confirms: selected === undefined ? {} : { [`limit:${selected}`]: value },
        };
      }
      const index = named ? this._programIndex(program, commands) : await this._selectedProgram(vin);
      return {
        field: 'charge_program_configure',
        payload: { charge_program: index, max_soc: { value } },
        confirms: { program: index, [`limit:${index}`]: value },
      };
    });
  }

  /**
   * Wählt ein Ladeprogramm ('DEFAULT', 'HOME', 'WORK', je nach Fahrzeug). Ohne
   * `maxSoc` bleibt die Ladegrenze dieses Programms unverändert; dafür muss der
   * Zustand des Fahrzeugs bekannt sein. `autoUnlock` legt fest, ob das Ladekabel nach
   * dem Laden automatisch entriegelt wird.
   */
  selectChargeProgram(vin, program, { maxSoc, autoUnlock } = {}) {
    return this._run(vin, 'chargeProgram', async () => {
      const { commands } = await this.capabilities(vin);
      if (commands.get('CHARGE_PROGRAM_CONFIGURE')?.isAvailable !== true) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl für das Ladeprogramm an.', { code: 'UNSUPPORTED' });
      }
      const index = this._programIndex(program, commands);
      const payload = { charge_program: index };

      if (!isBlank(maxSoc)) {
        const range = this._maxSocRange(commands, 'charge_program_configure', this._vehicles.get(vin));
        payload.max_soc = { value: this._checkMaxSoc(maxSoc, range) };
      } else {
        // Die bisherige Grenze des Programms mitsenden, damit sie erhalten bleibt. Ohne
        // Zustand ist sie unbekannt; wie das Fahrzeug eine fehlende Grenze deutet, steht
        // nicht fest, deshalb wird dann nichts gesendet.
        const current =
          this._recentlyConfirmed(vin, `limit:${index}`) ??
          programMaxSoc(await this._waitForState(vin, true), index);
        if (current !== null) payload.max_soc = { value: current };
      }
      if (!isBlank(autoUnlock)) {
        const unlock = toBoolean(autoUnlock);
        if (unlock === undefined) {
          throw new CommandError(`Ungültiger Wert "${autoUnlock}" für die Entriegelung des Ladekabels.`, { code: 'INVALID' });
        }
        const parameter = findParameter(commands.get('CHARGE_PROGRAM_CONFIGURE'), 'AUTO_UNLOCK');
        if (parameter === null || !allowsBool(parameter, unlock)) {
          throw new CommandError('Das Fahrzeug nimmt diese Einstellung zur Entriegelung des Ladekabels nicht an.', {
            code: 'UNSUPPORTED',
          });
        }
        payload.auto_unlock = { value: unlock };
      }
      const confirms = { program: index };
      if (payload.max_soc) confirms[`limit:${index}`] = payload.max_soc.value;
      return { field: 'charge_program_configure', payload, confirms };
    });
  }

  /** Startet die Vorklimatisierung. */
  startPreconditioning(vin) {
    return this._run(vin, 'preconditioningStart', async () => {
      const capabilities = await this.capabilities(vin, { needExtras: true });
      if (capabilities.commands.get('ZEV_PRECONDITIONING_START')?.isAvailable !== true) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl zum Start der Vorklimatisierung an.', {
          code: 'UNSUPPORTED',
        });
      }
      const now = {
        field: 'zev_preconditioning_start',
        payload: { departure_time: 0, type: PRECOND_TYPE.NOW },
        confirms: { preconditioning: PRECOND_TYPE.NOW },
      };
      if (this._alwaysNow(capabilities)) return now;
      // Fahrzeuge, die einen "jetzt"-Zustand melden, nehmen auch den "jetzt"-Start an.
      const state = await this._waitForState(vin, false);
      if (state?.get('precondNow')?.status === 'VALID') return now;
      const departure = wallClock(new Date(Date.now() + DEPARTURE_LEAD_MINUTES * 60_000), this._timeZone).minutes;
      return {
        field: 'zev_preconditioning_start',
        payload: { departure_time: departure, type: PRECOND_TYPE.DEPARTURE },
        confirms: { preconditioning: PRECOND_TYPE.DEPARTURE },
      };
    });
  }

  /** Stoppt die Vorklimatisierung. */
  stopPreconditioning(vin) {
    return this._run(vin, 'preconditioningStop', async () => {
      const capabilities = await this.capabilities(vin, { needExtras: true });
      if (capabilities.commands.get('ZEV_PRECONDITIONING_STOP')?.isAvailable !== true) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl zum Stopp der Vorklimatisierung an.', {
          code: 'UNSUPPORTED',
        });
      }
      let type = PRECOND_TYPE.NOW;
      if (!this._alwaysNow(capabilities)) {
        // Auf älteren Head-Units muss eine laufende Abfahrts-Vorklimatisierung als solche gestoppt werden.
        const started = this._recentlyConfirmed(vin, 'preconditioning');
        const state = started ? null : await this._waitForState(vin, false);
        if (started) type = started;
        else if (isActive(state?.get('precondActive'))) type = PRECOND_TYPE.DEPARTURE;
        else if (isActive(state?.get('precondNow'))) type = PRECOND_TYPE.NOW;
        else type = PRECOND_TYPE.UNKNOWN;
      }
      return { field: 'zev_preconditioning_stop', payload: { type }, confirms: { preconditioning: null } };
    });
  }

  /**
   * Setzt die Zieltemperatur der Klimatisierung in Grad Celsius. Eine Zahl gilt für
   * alle vorderen Zonen, ein Objekt wie `{frontLeft: 21, rearCenter: 20}` für einzelne.
   *
   * Wie die App sendet der Befehl stets alle vorderen Zonen des Fahrzeugs mit; eine
   * Zone ohne neuen Wert behält ihre bisherige Temperatur. Hintere Zonen gehen nur
   * mit, wenn eine von ihnen genannt ist.
   */
  setTemperature(vin, temperature) {
    return this._run(vin, 'temperature', async () => {
      const { commands } = await this.capabilities(vin);
      this._require(commands, 'TEMPERATURE_CONFIGURE', 'für die Temperatur');
      const allowed = this._temperatureZones(commands);
      const range = this._temperatureRange(commands);

      const requested = new Map();
      const check = (value) => {
        const degrees = toNumber(value);
        if (!(degrees >= range.min && degrees <= range.max) || (degrees * 2) % 1 !== 0) {
          throw new CommandError(
            `Ungültige Temperatur "${value}". Erlaubt sind ${range.min} bis ${range.max} °C in halben Graden.`,
            { code: 'INVALID' },
          );
        }
        return degrees;
      };
      if (temperature !== null && typeof temperature === 'object') {
        for (const [name, value] of Object.entries(temperature)) {
          if (isBlank(value)) continue;
          const zone = normalizeZone(name);
          if (!zone || !allowed.includes(zone)) {
            throw new CommandError(
              `Unbekannte Temperaturzone "${name}". Möglich: ${allowed.map(zoneKey).join(', ')}`,
              { code: 'INVALID' },
            );
          }
          requested.set(zone, check(value));
        }
      } else if (!isBlank(temperature)) {
        const degrees = check(temperature);
        for (const zone of allowed) if (zone.startsWith('FRONT')) requested.set(zone, degrees);
      }
      if (requested.size === 0) {
        throw new CommandError('Für diesen Befehl wird eine Temperatur benötigt.', { code: 'INVALID' });
      }

      const current = this._currentTemperatures(await this._waitForState(vin, false));
      const rearRequested = [...requested.keys()].some((zone) => !zone.startsWith('FRONT'));
      const points = [];
      for (const zone of allowed) {
        if (!zone.startsWith('FRONT') && !rearRequested) continue;
        const degrees = requested.get(zone) ?? this._recentlyConfirmed(vin, `temperature:${zone}`) ?? current.get(zone);
        // Eine Zone mit unbekannter Temperatur bleibt weg, damit sie nicht versehentlich verstellt wird.
        if (degrees === undefined) continue;
        points.push({ zone: TEMPERATURE_ZONE[zone], temperature_in_celsius: degrees });
      }
      return {
        field: 'temperature_configure',
        payload: { temperature_points: points },
        confirms: Object.fromEntries([...requested].map(([zone, degrees]) => [`temperature:${zone}`, degrees])),
      };
    });
  }

  /**
   * Schaltet die Sitzheizung für die Vorklimatisierung je Sitz ein oder aus, etwa
   * `{frontLeft: true, rearLeft: false}`. Nicht genannte Sitze bleiben unverändert.
   */
  configureSeats(vin, seats) {
    return this._run(vin, 'preconditioningSeats', async () => {
      const { commands } = await this.capabilities(vin);
      this._require(commands, 'ZEV_PRECONDITION_CONFIGURE_SEATS', 'für die Sitzheizung der Vorklimatisierung');
      const command = commands.get('ZEV_PRECONDITION_CONFIGURE_SEATS');

      const payload = {};
      for (const [name, value] of Object.entries(seats !== null && typeof seats === 'object' ? seats : {})) {
        if (isBlank(value)) continue;
        const seat = Object.hasOwn(SEATS, name) ? SEATS[name] : null;
        const enabled = toBoolean(value);
        if (!seat || enabled === undefined) {
          throw new CommandError(
            `Ungültige Angabe "${name}: ${value}". Möglich sind ${Object.keys(SEATS).join(', ')} mit true oder false.`,
            { code: 'INVALID' },
          );
        }
        // Manche Sitze lassen sich nur einschalten oder nur ausschalten.
        if (!allowsBool(findParameter(command, seat.parameter), enabled)) {
          throw new CommandError(
            `Das Fahrzeug lässt den Sitz ${name} nur ${enabled ? 'ausschalten' : 'einschalten'}.`,
            { code: 'INVALID' },
          );
        }
        payload[seat.field] = { value: enabled };
      }
      if (Object.keys(payload).length === 0) {
        throw new CommandError('Für diesen Befehl wird mindestens ein Sitz benötigt.', { code: 'INVALID' });
      }
      return { field: 'zev_precondition_configure_seats', payload };
    });
  }

  /**
   * Stellt eine einmalige Abfahrtszeit ein ('07:30' oder Minuten nach Mitternacht)
   * oder schaltet sie mit `false` oder 'off' ab. Die Zahl 0 bedeutet Mitternacht.
   */
  setDepartureTime(vin, time) {
    return this._run(vin, 'departureTime', async () => {
      const { commands } = await this.capabilities(vin);
      this._require(commands, 'ZEV_PRECONDITION_CONFIGURE', 'für die Abfahrtszeit');
      const modes = findParameter(commands.get('ZEV_PRECONDITION_CONFIGURE'), 'DEPARTURE_TIME_MODE')?.allowedEnums ?? [];

      // Eine 0 sind null Minuten nach Mitternacht, kein "aus".
      const off = Number.isNaN(toNumber(time)) && toBoolean(time) === false;
      const mode = off ? 'DISABLED' : 'SINGLE_DEPARTURE';
      if (modes.length > 0 && !modes.includes(mode)) {
        throw new CommandError('Das Fahrzeug nimmt diese Einstellung der Abfahrtszeit nicht an.', { code: 'UNSUPPORTED' });
      }
      if (mode === 'DISABLED') {
        return { field: 'zev_precondition_configure', payload: { departure_time_mode: DEPARTURE_MODE.DISABLED } };
      }

      let minutes = NaN;
      const clock = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? '').trim());
      if (clock) minutes = Number(clock[1]) < 24 && Number(clock[2]) < 60 ? Number(clock[1]) * 60 + Number(clock[2]) : NaN;
      else minutes = toNumber(time);
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1439) {
        throw new CommandError(
          `Ungültige Abfahrtszeit "${time}". Erwartet wird eine Uhrzeit wie 07:30 oder "off" zum Abschalten.`,
          { code: 'INVALID' },
        );
      }
      return {
        field: 'zev_precondition_configure',
        payload: { departure_time_mode: DEPARTURE_MODE.SINGLE_DEPARTURE, departure_time: minutes },
      };
    });
  }

  /** Lässt das Fahrzeug für einige Sekunden das Licht einschalten, um es zu finden. */
  flashLights(vin, { duration } = {}) {
    return this._run(vin, 'flashLights', async () => {
      const { commands } = await this.capabilities(vin);
      this._require(commands, 'SIGPOS_START', 'für das Lichtsignal');
      const types = findParameter(commands.get('SIGPOS_START'), 'SIGPOS_TYPE')?.allowedEnums ?? [];
      if (types.length > 0 && !types.includes('LIGHT_ONLY')) {
        throw new CommandError('Das Fahrzeug nimmt kein reines Lichtsignal an.', { code: 'UNSUPPORTED' });
      }
      const max = this._signalSeconds(commands);
      const seconds = isBlank(duration) ? Math.min(DEFAULT_SIGNAL_SECONDS, max) : toNumber(duration);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > max) {
        throw new CommandError(`Ungültige Dauer "${duration}". Erlaubt sind 1 bis ${max} Sekunden.`, { code: 'INVALID' });
      }
      return {
        field: 'sigpos_start',
        payload: {
          horn_repeat: 0,
          horn_type: SIGNAL.horn.HORN_OFF,
          light_type: SIGNAL.light.DIPPED_HEAD_LIGHT,
          sigpos_duration: seconds,
          sigpos_type: SIGNAL.type.LIGHT_ONLY,
        },
      };
    });
  }

  /** Löst den Alarm der Alarmanlage aus. mbapi2020 setzt diesen Befehl nicht um; er folgt dem Schema. */
  startAlarm(vin, { duration } = {}) {
    return this._run(vin, 'alarmStart', async () => {
      const { commands } = await this.capabilities(vin);
      this._require(commands, 'THEFTALARM_START', 'zum Auslösen des Alarms');
      const seconds = isBlank(duration) ? DEFAULT_ALARM_SECONDS : toNumber(duration);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_ALARM_SECONDS) {
        throw new CommandError(
          `Ungültige Dauer "${duration}". Erlaubt sind 1 bis ${MAX_ALARM_SECONDS} Sekunden.`,
          { code: 'INVALID' },
        );
      }
      return { field: 'theftalarm_start', payload: { alarm_duration_in_seconds: seconds } };
    });
  }

  /**
   * Schaltet den Innenraumschutz ('interiorProtection') oder den Abschleppschutz
   * ('towProtection') der Alarmanlage ein oder aus. Folgt dem Schema; mbapi2020 setzt
   * diese Befehle nicht um.
   */
  setProtection(vin, name, enabled) {
    return this._run(vin, name, async () => {
      const protection = PROTECTIONS[name];
      const on = toBoolean(enabled);
      if (on === undefined) {
        throw new CommandError('Für diesen Befehl wird true oder false benötigt.', { code: 'INVALID' });
      }
      const { commands } = await this.capabilities(vin);
      const capability = on ? protection.on : protection.off;
      this._require(commands, capability, `um ${protection.text} ${on ? 'einzuschalten' : 'auszuschalten'}`);
      return { field: capability.toLowerCase(), payload: {} };
    });
  }

  /** Befehle ohne Parameter, siehe `SIMPLE_COMMANDS`. */
  simple(vin, name) {
    return this._run(vin, name, async () => {
      const command = SIMPLE_COMMANDS[name];
      const { commands } = await this.capabilities(vin);
      this._require(commands, command.capability, command.purpose);
      return { field: command.field, payload: command.payload ?? {} };
    });
  }

  /**
   * Verarbeitet die Statusmeldungen des Servers zu gesendeten Befehlen
   * (Inhalt von `apptwin_command_status_updates_by_vin`).
   */
  handleStatusUpdates(data) {
    for (const [vin, byVin] of Object.entries(data?.updates_by_vin ?? {})) {
      for (const status of Object.values(byVin?.updates_by_pid ?? {})) {
        const state = status.state ?? 'UNKNOWN_COMMAND_STATE';
        const errors = (status.errors ?? []).map(({ code, message }) => ({ code: code ?? '', message: message ?? '' }));
        const pending = this._findPending(vin, status.request_id, status.process_id, FINAL_STATES.has(state));
        if (pending && status.process_id) pending.processId = status.process_id;
        const event = {
          vin,
          command: pending?.name ?? null,
          requestId: status.request_id || pending?.requestId || null,
          state,
          type: status.type ?? null,
          processId: status.process_id ?? null,
          timestamp: status.timestamp_in_ms ?? null,
          errors,
        };
        this._onStatus(event);

        if (!pending || !FINAL_STATES.has(state)) continue;
        if (state === 'FINISHED') {
          pending.resolve(event);
        } else {
          const detail = errors.map((error) => [error.code, error.message].filter(Boolean).join(': ')).join('; ');
          pending.reject(
            new CommandError(`Das Fahrzeug hat den Befehl abgelehnt${detail ? `: ${detail}` : '.'}`, {
              code: 'FAILED',
              errors,
              requestId: event.requestId,
            }),
          );
        }
      }
    }
  }

  _findPending(vin, requestId, processId, final) {
    if (requestId && this._pending.has(requestId)) return this._pending.get(requestId);
    // Meldungen ohne Anfrage-ID gehören zum einzigen offenen Befehl dieses Fahrzeugs, sofern
    // sie nicht verspätet zu einem Befehl kommen, der schon beendet ist.
    if (!requestId && !this._ended.has(processId)) {
      // Nennt die Meldung eine andere Vorgangsnummer, stammt sie von einem fremden Befehl, etwa
      // aus der App. Ein Ergebnis zählt erst, wenn eine Vorgangsnummer bekannt ist. Die erste
      // Zwischenmeldung ohne Anfrage-ID legt sie fest. Das könnte auch eine fremde sein; ob
      // Mercedes die Anfrage-ID je weglässt, ist nicht bekannt.
      const candidates = [...this._pending.values()].filter(
        (pending) => pending.vin === vin && (pending.processId ? !processId || pending.processId === processId : !final),
      );
      if (candidates.length === 1) return candidates[0];
    }
    return null;
  }

  /**
   * Gemeinsamer Ablauf aller Befehle: Verbindung sicherstellen, Befehl bauen,
   * senden und auf das Ergebnis warten. Dass je Fahrzeug nur einer läuft, stellt `execute`
   * sicher. `build` liefert Feld und Inhalt der Nachricht und in `confirms` die Werte, die
   * mit der Bestätigung gelten.
   */
  async _run(vin, name, build) {
    const requestId = crypto.randomUUID();
    this._active += 1;
    try {
      // Die Verbindung bleibt offen, bis die Bestätigung da ist.
      this._socket.hold(this._holdMs);
      try {
        await this._socket.ensureConnected(this._connectTimeoutMs);
      } catch (error) {
        throw new CommandError(error.message, { code: 'NOT_CONNECTED' });
      }
      let request;
      try {
        request = await build();
      } catch (error) {
        // Ohne die Fähigkeiten des Fahrzeugs steht nicht fest, welche Befehlsvariante es annimmt.
        if (!isTemporary(error)) throw error;
        throw new CommandError(
          `Die Fähigkeiten des Fahrzeugs ließen sich nicht abrufen; der Befehl wurde nicht gesendet. ${error.message}`,
          { code: 'NO_CAPABILITIES' },
        );
      }
      const { field, payload, confirms = {} } = request;
      if (this._queues.get(vin)?.signal?.aborted) throw cancelled();

      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const seconds = Math.round(this._timeoutMs / 1000);
          reject(
            new CommandError(
              `Keine Bestätigung innerhalb von ${seconds} s. Der Befehl kann trotzdem noch ausgeführt werden.`,
              { code: 'TIMEOUT', requestId },
            ),
          );
        }, this._timeoutMs);
        const settle = (callback) => (value) => {
          clearTimeout(timer);
          callback(value);
        };
        this._pending.set(requestId, { vin, name, requestId, resolve: settle(resolve), reject: settle(reject) });
      });

      try {
        this._socket.send(encodeClientMessage({ commandRequest: { vin, request_id: requestId, [field]: payload } }));
      } catch (error) {
        this._pending.get(requestId)?.reject(new CommandError(error.message, { code: 'NOT_CONNECTED' }));
      }
      const event = await result;
      this._confirm(vin, confirms);
      return { command: name, vin, requestId, state: event.state, type: event.type, timestamp: event.timestamp };
    } finally {
      const processId = this._pending.get(requestId)?.processId;
      if (processId) this._ended.add(processId);
      if (this._ended.size > ENDED_LIMIT) this._ended.delete(this._ended.values().next().value);
      this._pending.delete(requestId);
      this._active -= 1;
      if (this._active === 0) this._socket.release();
    }
  }

  /** Merkt sich die Werte eines bestätigten Befehls, siehe `_recentlyConfirmed`. */
  _confirm(vin, values) {
    const confirmed = this._confirmed.get(vin) ?? new Map();
    this._confirmed.set(vin, confirmed);
    for (const [key, value] of Object.entries(values)) confirmed.set(key, { time: Date.now(), value });
  }

  /**
   * Wert, den das Fahrzeug eben erst bestätigt hat, sonst undefined. Folgt ein Befehl direkt
   * auf einen anderen, ist der gemeldete Zustand oft noch der alte. Ein Befehl, der bisherige
   * Werte mitsendet, würde den vorigen damit rückgängig machen.
   */
  _recentlyConfirmed(vin, key) {
    const entry = this._confirmed.get(vin)?.get(key);
    return entry && Date.now() - entry.time < this._confirmedValidMs ? entry.value : undefined;
  }

  /** Bricht ab, wenn das Fahrzeug den nötigen Befehl nicht annimmt. */
  _require(commands, capability, purpose) {
    if (commands.get(capability)?.isAvailable !== true) {
      throw new CommandError(`Das Fahrzeug nimmt keinen Befehl ${purpose} an.`, { code: 'UNSUPPORTED' });
    }
  }

  /** Temperaturzonen, die das Fahrzeug nennt, in der Reihenfolge des Befehls. */
  _temperatureZones(commands) {
    const named = (findParameter(commands.get('TEMPERATURE_CONFIGURE'), 'TEMPERATURE_POINTS_ZONE')?.allowedEnums ?? [])
      .map(normalizeZone)
      .filter(Boolean);
    const zones = named.length > 0 ? named : DEFAULT_TEMPERATURE_ZONES;
    return TEMPERATURE_ZONES.filter((zone) => zones.includes(zone));
  }

  _temperatureRange(commands) {
    const parameter = findParameter(commands.get('TEMPERATURE_CONFIGURE'), 'TEMPERATURE_POINTS_TEMPERATURE');
    return {
      min: Number(parameter?.minValue ?? DEFAULT_TEMPERATURE_RANGE.min),
      max: Number(parameter?.maxValue ?? DEFAULT_TEMPERATURE_RANGE.max),
    };
  }

  /** Längste Dauer des Lichtsignals in Sekunden, die das Fahrzeug nennt. */
  _signalSeconds(commands) {
    const max = Number(findParameter(commands.get('SIGPOS_START'), 'SIGPOS_DURATION')?.maxValue);
    return max > 0 ? max : DEFAULT_SIGNAL_SECONDS;
  }

  /** Aktuelle Zieltemperaturen je Zone in Grad Celsius, soweit das Fahrzeug sie meldet. */
  _currentTemperatures(state) {
    const current = new Map();
    if (!state) return current;
    for (const [name, degrees] of Object.entries(targetTemperatures(state))) {
      const zone = normalizeZone(name);
      if (zone) current.set(zone, degrees);
    }
    return current;
  }

  _alwaysNow({ precondNow, headUnitType }) {
    return precondNow || ALWAYS_NOW_HEAD_UNITS.has(headUnitType);
  }

  /**
   * Feld des Befehls, mit dem die Ladegrenze gesetzt wird: `charging_configure`, wenn das
   * Fahrzeug es anbietet und kein Programm genannt ist, das sich nur mit
   * `charge_program_configure` setzen lässt; sonst `charge_program_configure`.
   */
  _maxSocField(commands, named) {
    const has = (name) => commands.get(name)?.isAvailable === true;
    return has('CHARGING_CONFIGURE') && !(named && has('CHARGE_PROGRAM_CONFIGURE'))
      ? 'charging_configure'
      : 'charge_program_configure';
  }

  /**
   * Bereich der Ladegrenze für den Befehl, der gesendet wird, wie in mbapi2020: der
   * Parameter MAX_SOC dieses Befehls, ohne Angabe 0–100 % in Einerschritten bei
   * `charging_configure` und 50–100 % in Zehnerschritten bei `charge_program_configure`.
   * Meldet das Fahrzeug eine untere oder obere Grenze (maxSocLowerLimit, maxSocUpperLimit),
   * engt sie den Bereich ein, solange er dadurch nicht leer wird. Anders als in mbapi2020
   * bleiben dabei die Schritte des Befehls erhalten.
   */
  _maxSocRange(commands, field, state) {
    const chargingConfigure = field === 'charging_configure';
    const defaults = chargingConfigure ? CHARGING_CONFIGURE_MAX_SOC_RANGE : DEFAULT_MAX_SOC_RANGE;
    const parameter = chargingConfigure
      ? (findParameter(commands.get('CHARGING_CONFIGURE'), 'MAX_SOC') ??
        findParameter(commands.get('CHARGING_CONFIGURE'), 'CHARGING_MAX_SOC'))
      : (findParameter(commands.get('CHARGE_PROGRAM_CONFIGURE'), 'MAX_SOC') ??
        findParameter(commands.get('BATTERY_MAX_SOC_CONFIGURE'), 'MAX_SOC'));
    const range = {
      min: Number(parameter?.minValue ?? defaults.min),
      max: Number(parameter?.maxValue ?? defaults.max),
      step: Number(parameter?.steps ?? defaults.step) || defaults.step,
    };
    if (range.step < 0) range.step = defaults.step;

    // Die Grenzen verschieben die Schritte des Befehls nicht: Bei 50, 60, 70, ... beginnt der
    // Bereich mit Untergrenze 55 bei 60. Eine 0 gilt als keine Angabe.
    const limit = (key) => {
      const value = state?.value(key);
      return typeof value === 'number' && value > 0 ? value : null;
    };
    const steps = (value) => (value - range.min) / range.step;
    const lower = limit('maxSocLowerLimit');
    const upper = limit('maxSocUpperLimit');
    const min = lower === null ? range.min : range.min + Math.max(0, Math.ceil(steps(lower))) * range.step;
    const max =
      upper === null || upper >= range.max ? range.max : range.min + Math.floor(steps(upper)) * range.step;
    return min <= max ? { ...range, min, max } : range;
  }

  /** Namen der Ladeprogramme, die das Fahrzeug nennt (ohne Angabe: keine Einschränkung, leere Liste). */
  _allowedPrograms(commands) {
    return (findParameter(commands.get('CHARGE_PROGRAM_CONFIGURE'), 'CHARGE_PROGRAM')?.allowedEnums ?? []).map(
      normalizeProgram,
    );
  }

  /** Prüft die Ladegrenze gegen den Bereich aus `_maxSocRange`. */
  _checkMaxSoc(maxSoc, range) {
    const value = typeof maxSoc === 'string' && maxSoc.trim() !== '' ? Number(maxSoc) : maxSoc;
    const valid =
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= range.min &&
      value <= range.max &&
      (value - range.min) % range.step === 0;
    if (!valid) {
      const steps = range.step > 1 ? ` in Schritten von ${range.step}` : '';
      throw new CommandError(
        `Ungültige Ladegrenze "${maxSoc}". Erlaubt sind ${range.min} bis ${range.max} %${steps}.`,
        { code: 'INVALID' },
      );
    }
    return value;
  }

  /** Wandelt den Namen eines Ladeprogramms in seinen Wert und prüft ihn gegen die erlaubten Programme. */
  _programIndex(program, commands) {
    const name = normalizeProgram(program);
    const allowed = this._allowedPrograms(commands);
    const known = Object.hasOwn(CHARGE_PROGRAMS, name);
    if (!known || (allowed.length > 0 && !allowed.includes(name))) {
      const choices = allowed.length > 0 ? allowed : Object.keys(CHARGE_PROGRAMS);
      throw new CommandError(`Unbekanntes Ladeprogramm "${program}". Möglich: ${choices.join(', ')}`, {
        code: 'INVALID',
      });
    }
    return CHARGE_PROGRAMS[name];
  }

  /** Wert des gerade gewählten Ladeprogramms; wartet dafür auf den Fahrzeugzustand. */
  async _selectedProgram(vin) {
    const confirmed = this._recentlyConfirmed(vin, 'program');
    if (confirmed !== undefined) return confirmed;
    const index = selectedProgram(await this._waitForState(vin, true));
    if (index === undefined) {
      throw new CommandError(
        'Das gewählte Ladeprogramm ist nicht bekannt. Bitte das Programm ausdrücklich angeben.',
        { code: 'NO_STATE' },
      );
    }
    return index;
  }

  /**
   * Liefert den Zustand des Fahrzeugs. Nach einem frischen Verbindungsaufbau
   * trifft er erst kurz darauf ein, deshalb wird einen Moment gewartet.
   */
  async _waitForState(vin, required) {
    const deadline = Date.now() + this._stateWaitMs;
    for (;;) {
      const state = this._vehicles.get(vin);
      if (state) return state;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (required) {
      throw new CommandError('Der Zustand des Fahrzeugs ist noch nicht bekannt; der Befehl wurde nicht gesendet.', {
        code: 'NO_STATE',
      });
    }
    return null;
  }
}

module.exports = { Commands, COMMAND_NAMES, CHARGE_PROGRAMS, normalizeProgram, normalizeZone, toBoolean };
