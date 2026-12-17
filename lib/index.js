'use strict';

const { MercedesClient } = require('./client');
const { Auth } = require('./auth');
const { RestClient } = require('./rest');
const { MercedesSocket, STATE } = require('./socket');
const { AppProfile } = require('./app-profile');
const { FileTokenStore } = require('./token-store');
const { VehicleState, summarizeEv, summarizeDetails, summarizePosition } = require('./vehicle-state');
const { Commands, COMMAND_NAMES } = require('./commands');
const { LastKnown } = require('./last-known');
const constants = require('./constants');
const errors = require('./errors');
const proto = require('./proto');

module.exports = {
  MercedesClient,
  Auth,
  RestClient,
  MercedesSocket,
  STATE,
  AppProfile,
  FileTokenStore,
  VehicleState,
  summarizeEv,
  summarizeDetails,
  summarizePosition,
  Commands,
  COMMAND_NAMES,
  LastKnown,
  REGIONS: Object.keys(constants.REGIONS),
  constants,
  errors,
  proto,
  ...errors,
};
