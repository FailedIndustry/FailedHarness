const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

/** Android keeps an app off satellite networks unless it names itself here. */
module.exports = function withAndroidSatelliteData(config) {
  return withAndroidManifest(config, (modConfig) => {
    AndroidConfig.Manifest.addMetaDataItemToMainApplication(
      AndroidConfig.Manifest.getMainApplicationOrThrow(modConfig.modResults),
      "android.telephony.PROPERTY_SATELLITE_DATA_OPTIMIZED",
      config.android.package,
    );
    return modConfig;
  });
};
