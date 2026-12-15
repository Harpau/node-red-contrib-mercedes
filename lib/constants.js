'use strict';

/**
 * Alle Werte, mit denen sich die Bibliothek als Mercedes-Benz-App ausgibt.
 *
 * Quelle: https://github.com/ReneNulschDE/mbapi2020 (const.py, app_version.py).
 * Wenn Mercedes die App aktualisiert, müssen meist nur die Werte in dieser Datei
 * nachgezogen werden.
 */

const RIS_OS_NAME = 'ios';
const RIS_OS_VERSION = '26.3';
const RIS_SDK_VERSION = '4.20.1';

const APP_USER_AGENT = 'Mercedes-Benz/3044 CFNetwork/3860.400.22 Darwin/25.3.0';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6.6 Mobile/15E148 Safari/604.1';
const BROWSER_INFO = { browserName: 'Mobile Safari', browserVersion: '15.6.6', osName: 'iOS' };

const LOGIN_BASE_URL = 'https://id.mercedes-benz.com';
const LOGIN_CLIENT_ID = '62778dc4-1de3-44f4-af95-115f06a3a008';
const LOGIN_REDIRECT_URI = 'rismycar://login-callback';
const LOGIN_SCOPE = 'email profile ciam-uid phone openid offline_access';

const DEFAULT_LOCALE = 'en-GB';
const API_LOCALE = 'de-DE';

const REGION_EUROPE = 'Europe';
const REGION_NORAM = 'North America';
const REGION_APAC = 'Asia-Pacific';

const sdkUserAgent = (name, prefix) => (version) =>
  `${name} ${prefix}${version}, ${RIS_OS_NAME} ${RIS_OS_VERSION}, SDK ${RIS_SDK_VERSION}`;
const staticUserAgent = () => APP_USER_AGENT;

/**
 * Regionsabhängige Einstellungen. China fehlt bewusst: Der Login braucht dort
 * ein Captcha und einen SMS-Code und lässt sich nicht automatisieren.
 */
const REGIONS = {
  [REGION_EUROPE]: {
    restUrl: 'https://bff.emea-prod.mobilesdk.mercedes-benz.com',
    websocketUrl: 'wss://websocket.emea-prod.mobilesdk.mercedes-benz.com/v2/ws',
    widgetUrl: 'https://widget.emea-prod.mobilesdk.mercedes-benz.com',
    applicationName: 'mycar-store-ece',
    applicationVersion: '1.73.0',
    appStoreCountry: 'de',
    oauthUserAgent: staticUserAgent,
    websocketUserAgent: staticUserAgent,
    websocketHeaders: {},
    websocketCompression: false,
  },
  [REGION_NORAM]: {
    restUrl: 'https://bff.amap-prod.mobilesdk.mercedes-benz.com',
    websocketUrl: 'wss://websocket.amap-prod.mobilesdk.mercedes-benz.com/v2/ws',
    widgetUrl: 'https://widget.amap-prod.mobilesdk.mercedes-benz.com',
    applicationName: 'mycar-store-us',
    applicationVersion: '3.71.0',
    appStoreCountry: 'us',
    oauthUserAgent: staticUserAgent,
    websocketUserAgent: sdkUserAgent('mycar-store-us', 'v'),
    websocketHeaders: { 'X-Locale': 'en-US', 'Accept-Encoding': 'gzip' },
    websocketCompression: true,
  },
  [REGION_APAC]: {
    restUrl: 'https://bff.amap-prod.mobilesdk.mercedes-benz.com',
    websocketUrl: 'wss://websocket.amap-prod.mobilesdk.mercedes-benz.com/v2/ws',
    widgetUrl: 'https://widget.amap-prod.mobilesdk.mercedes-benz.com',
    applicationName: 'mycar-store-ap',
    applicationVersion: '1.71.0',
    appStoreCountry: 'au',
    oauthUserAgent: sdkUserAgent('mycar-store-ap', ''),
    websocketUserAgent: sdkUserAgent('mycar-store-ap', ''),
    websocketHeaders: {},
    websocketCompression: false,
  },
};

// Der Widget-Endpunkt liefert je nach Betriebssystem andere Attribute.
const WIDGET_USECASE = 'widget_tank';
const WIDGET_ANDROID_PROFILE = { name: 'android', version: '14' };

module.exports = {
  RIS_OS_NAME,
  RIS_OS_VERSION,
  RIS_SDK_VERSION,
  APP_USER_AGENT,
  BROWSER_USER_AGENT,
  BROWSER_INFO,
  LOGIN_BASE_URL,
  LOGIN_CLIENT_ID,
  LOGIN_REDIRECT_URI,
  LOGIN_SCOPE,
  DEFAULT_LOCALE,
  API_LOCALE,
  REGION_EUROPE,
  REGION_NORAM,
  REGION_APAC,
  REGIONS,
  WIDGET_USECASE,
  WIDGET_ANDROID_PROFILE,
};
