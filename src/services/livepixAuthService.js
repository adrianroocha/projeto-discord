const config = require('../config');
const {
  createLivePixAuthService: createLivePixAuthServiceWithConfig,
  LivePixAuthError,
} = require('./livepixAuthServiceFactory');

function createLivePixAuthService(options = {}) {
  return createLivePixAuthServiceWithConfig({
    ...options,
    config: options.config || config,
  });
}

const defaultService = createLivePixAuthService();
defaultService.createLivePixAuthService = createLivePixAuthService;
defaultService.LivePixAuthError = LivePixAuthError;

module.exports = defaultService;
