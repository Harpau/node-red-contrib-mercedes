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

/** Vorübergehender Fehler (Netzwerk, 5xx); das gespeicherte Token bleibt gültig. */
class TemporaryError extends MercedesError {}

/** Die REST-API hat mit einem Fehlerstatus geantwortet. */
class ApiError extends MercedesError {
  constructor(message, status, body = null) {
    super(message);
    this.status = status;
    this.body = body;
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
};
