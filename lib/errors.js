'use strict';

/** Basisklasse aller Fehler dieser Bibliothek. */
class MercedesError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = this.constructor.name;
  }
}

/** Die Zugangsdaten oder das Token wurden abgelehnt; eine neue Anmeldung ist nötig. */
class AuthError extends MercedesError {}

/** Das Konto verlangt eine Zwei-Faktor-Anmeldung; die wird nicht unterstützt. */
class TwoFactorError extends AuthError {}

/** Die Nutzungsbedingungen konnten bei der Anmeldung nicht bestätigt werden. */
class LegalTermsError extends AuthError {}

/** Mercedes drosselt die Anfragen (HTTP 429). Zugangsdaten und Token sind nicht falsch. */
class RateLimitedError extends MercedesError {
  constructor(message, retryAfterSeconds = null) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Vorübergehender Fehler (Netzwerk, 5xx); das gespeicherte Token bleibt gültig.
 * `retryAfterSeconds` nennt die Wartezeit bis zum nächsten sinnvollen Versuch, sofern bekannt.
 */
class TemporaryError extends MercedesError {
  constructor(message, { retryAfterSeconds = null, ...options } = {}) {
    super(message, options);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Die REST-API hat mit einem Fehlerstatus geantwortet. */
class ApiError extends MercedesError {
  constructor(message, status, body = null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * Ein Befehl an das Fahrzeug wurde nicht gesendet, abgelehnt oder nicht bestätigt.
 * `code` nennt den Grund: 'UNSUPPORTED', 'INVALID', 'BUSY' (zu viele oder zu lange
 * wartende Befehle), 'CANCELLED', 'NOT_CONNECTED', 'NO_CAPABILITIES', 'NO_STATE',
 * 'TIMEOUT' oder 'FAILED'. Bei 'FAILED' enthält `errors` die Meldungen des Fahrzeugs
 * als Liste von `{code, message}`.
 */
class CommandError extends MercedesError {
  constructor(message, { code = 'FAILED', errors = [], requestId = null } = {}) {
    super(message);
    this.code = code;
    this.errors = errors;
    this.requestId = requestId;
  }
}

module.exports = {
  MercedesError,
  AuthError,
  TwoFactorError,
  LegalTermsError,
  RateLimitedError,
  TemporaryError,
  ApiError,
  CommandError,
};
