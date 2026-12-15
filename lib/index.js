'use strict';

const { MercedesClient } = require('./client');
const { Auth } = require('./auth');
const { RestClient } = require('./rest');
const { MercedesSocket, STATE } = require('./socket');
const { AppProfile } = require('./app-profile');
const { FileTokenStore } = require('./token-store');
const { VehicleState, summarizeEv } = require('./vehicle-state');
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
  REGIONS: Object.keys(constants.REGIONS),
  constants,
  errors,
  proto,
  ...errors,
};
