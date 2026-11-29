// Podfile build-setting fixes so React Native 0.79 (Expo SDK 53, the newest RN the pinned
// Segment 2.20.x builds on) compiles with current Xcode. Build settings only; no SDK code.
//
// 1. Every pod target, resource bundles included, gets at least the app's iOS deployment
//    target. Recent Xcode rejects targets below iOS 15; the resource bundle of
//    @react-native-async-storage/async-storage 2.1.2 declares 13.4.
// 2. The `fmt` pod (11.0.2, bundled by RN 0.79) is compiled as C++17. Under C++20 its
//    `consteval` format strings fail with current Apple clang ("call to consteval function …
//    is not a constant expression"); fmt turns consteval off below C++20.
const { withPodfile } = require("expo/config-plugins");

const MARKER = "# hapsu-rn-recorder: Xcode compatibility for RN 0.79 pods";

module.exports = function withPodsDeploymentTarget(config, { target = "15.1" } = {}) {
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
      "        c.build_settings['CLANG_CXX_LANGUAGE_STANDARD'] = 'c++17' if t.name == 'fmt'",
      "      end",
      "    end",
    ].join("\n");
    // After react_native_post_install, which sets C++20 on every pod.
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
