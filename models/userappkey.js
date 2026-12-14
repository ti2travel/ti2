const Sequelize = require('sequelize');
const R = require('ramda');
const jwt = require('jsonwebtoken');
const { encrypt, decrypt } = require('../lib/security');
const buildCorruptedTokenError = require('../lib/corrupted-token-error');
const { readBookingStatusMap } = require('../lib/booking-status');
const db = require('./db');

const removeEmptyAttributes = obj => R.reject(R.anyPass([R.isEmpty, R.isNil]))(obj);

const UserAppKey = db.define('UserAppKey', {
  id: {
    allowNull: false,
    type: Sequelize.INTEGER(10),
    primaryKey: true,
    autoIncrement: true,
  },
  userId: {
    type: Sequelize.STRING,
    allowNull: false,
    validate: {
      is: /^((?!true|false|TRUE|FALSE).){1,255}$/,
    },
  },
  integrationId: {
    type: Sequelize.STRING,
    allowNull: false,
    validate: {
      is: /^((?!true|false|TRUE|FALSE).){1,255}$/,
    },
  },
  hint: {
    type: Sequelize.STRING,
    allowNull: false,
    validate: {
      is: /^((?!true|false|TRUE|FALSE).){1,255}$/,
    },
  },
  appKey: {
    type: Sequelize.TEXT,
    allowNull: false,
    set: function setter(value, field) {
      if (typeof value === 'object') {
        const newValue = encrypt(JSON.stringify(value));
        this.setDataValue(field, newValue);
      } else {
        this.setDataValue(field, encrypt(value));
      }
    },
  },
  token: {
    type: Sequelize.VIRTUAL,
    async get() {
      const encryptedAppKey = this.getDataValue('appKey');
      if (!encryptedAppKey) return {};

      let appKey;
      if (encryptedAppKey.includes('%')) {
        try {
          const decryptedAppKey = decrypt(encryptedAppKey);
          if (!decryptedAppKey) return {};
          appKey = JSON.parse(decryptedAppKey);
        } catch (err) {
          throw buildCorruptedTokenError({
            integrationId: this.getDataValue('integrationId'),
            userId: this.getDataValue('userId'),
            hint: this.getDataValue('hint'),
            cause: err,
          });
        }
      } else {
        // Legacy unencrypted JWT stored in appKey – decode payload as token object
        try {
          const decodedAppKey = jwt.decode(encryptedAppKey);
          if (!decodedAppKey) {
            throw buildCorruptedTokenError({
              integrationId: this.getDataValue('integrationId'),
              userId: this.getDataValue('userId'),
              hint: this.getDataValue('hint'),
              cause: new Error('Invalid or corrupted JWT'),
            });
          }
          appKey = decodedAppKey;
        } catch (err) {
          if (err.name === 'CorruptedTokenError') throw err;
          throw buildCorruptedTokenError({
            integrationId: this.getDataValue('integrationId'),
            userId: this.getDataValue('userId'),
            hint: this.getDataValue('hint'),
            cause: err,
          });
        }
      }

      const sqldb = require('./index');
      const where = { userId: this.getDataValue('userId'), integrationId: this.getDataValue('integrationId') };
      const row = await sqldb.UserIntegrationSettings.findOne({ where });
      const { bookingStatusMap: storedStatusMap, ...settings } = (row && row.settings) || {};
      const bookingStatusMap = row && readBookingStatusMap(row, storedStatusMap);
      return UserAppKey.mergeTokenPayload(
        appKey,
        { ...settings, ...(bookingStatusMap && { bookingStatusMap }) },
        this.getDataValue('configuration'),
      );
    },
  },
  configuration: {
    type: Sequelize.JSON,
    allowNull: true,
  },
}, {});

/** Merge order: appKey base, then settings (so updated UserIntegrationSettings are used), then configuration. */
UserAppKey.mergeTokenPayload = (appKey, settings, configuration) => {
  const base = appKey ? R.omit(['bookingStatusMap'], removeEmptyAttributes(appKey)) : {};
  const settingsObj = settings || {};
  const configPart = configuration != null ? { configuration } : {};
  return {
    ...base,
    ...settingsObj,
    ...configPart,
  };
};

UserAppKey.associate = models => {
  UserAppKey.belongsTo(models.User, {
    foreignKey: 'userId',
    as: 'user',
  });
  UserAppKey.belongsTo(models.Integration, {
    foreignKey: 'integrationId',
    as: 'integration',
  });
};
module.exports = UserAppKey;
