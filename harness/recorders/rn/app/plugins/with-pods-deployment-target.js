// Podfile build-setting fix so legacy pod targets compile with current Xcode. Build settings only;
// no SDK code.
//
// Every pod target, resource bundles included, gets at least the app's iOS deployment target
// (16.4 on Expo SDK 58). Recent Xcode rejects targets below iOS 15, while
// @react-native-async-storage/async-storage 2.2.0 declares 13.4, @segment/analytics-react-native
// 2.24.2 and @segment/sovran-react-native 1.1.5 declare 11.0, and react-native-get-random-values
// 2.1.0 declares 9.0.
const { withPodfile } = require("expo/config-plugins");

const MARKER = "# hapsu-rn-recorder: raise pod iOS deployment targets";

module.exports = function withPodsDeploymentTarget(config, { target = "16.4" } = {}) {
  return withPodfile(config, (cfg) => {
    const podfile = cfg.modResults.contents;
    if (podfile.includes(MARKER)) return cfg;
    const hook = [
      `    ${MARKER}`,
      "    installer.pods_project.targets.each do |t|",
      "      t.build_configurations.each do |c|",
      `        if c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'].to_f < ${target}`,
      `          c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${target}'`,
      "        end",
      "      end",
      "    end",
    ].join("\n");
    const rnPostInstall = /react_native_post_install\([\s\S]*?\n\s*\)\n/;
    if (!rnPostInstall.test(podfile)) {
      throw new Error(
        "with-pods-deployment-target: react_native_post_install not found in Podfile",
      );
    }
    cfg.modResults.contents = podfile.replace(rnPostInstall, (m) => `${m}${hook}\n`);
    return cfg;
  });
};
