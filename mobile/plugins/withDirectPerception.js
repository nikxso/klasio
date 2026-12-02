const {
  withAppBuildGradle,
  withProjectBuildGradle,
  withGradleProperties,
  withMainApplication,
  withDangerousMod,
  withXcodeProject,
  withInfoPlist,
  IOSConfig,
  createRunOncePlugin,
} = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ONNX_DEPENDENCY = 'implementation("com.microsoft.onnxruntime:onnxruntime-android:1.20.0")';
const PACKAGE_IMPORT = 'import com.klasio.app.perception.DirectPerceptionPackage';

/**
 * Add ONNX Runtime Android dependency to app/build.gradle
 */
function addOnnxDependency(buildGradle) {
  if (buildGradle.includes('com.microsoft.onnxruntime:onnxruntime-android')) {
    return buildGradle;
  }
  return buildGradle.replace(
    /dependencies\s*\{/,
    `dependencies {\n    // ONNX Runtime Android for on-device neural perception\n    ${ONNX_DEPENDENCY}`
  );
}

/**
 * Register DirectPerceptionPackage in MainApplication.kt
 */
function modifyMainApplication(mainApplication) {
  let content = mainApplication;

  // Add import if missing (after package statement)
  if (!content.includes(PACKAGE_IMPORT)) {
    content = content.replace(
      /(package\s+[^\n]+)/,
      `$1\n\n${PACKAGE_IMPORT}`
    );
  }

  // Register package in reactHost packageList
  if (!content.includes('add(DirectPerceptionPackage())')) {
    if (content.includes('PackageList(this).packages.apply {')) {
      content = content.replace(
        'PackageList(this).packages.apply {',
        'PackageList(this).packages.apply {\n          add(DirectPerceptionPackage())'
      );
    } else {
      content = content.replace(
        'PackageList(this).packages',
        'PackageList(this).packages.apply {\n          add(DirectPerceptionPackage())\n        }'
      );
    }
  }

  return content;
}

/**
 * Copy native Kotlin files and neural model assets
 */
async function copyNativeFilesAndAssets(config) {
  const projectRoot = config.modRequest.projectRoot;
  const platformRoot = config.modRequest.platformProjectRoot;

  // 1. Copy Kotlin perception package files
  const nativeSrcDir = path.join(
    projectRoot,
    'native/android/src/main/java/com/klasio/app/perception'
  );
  const destSrcDir = path.join(
    platformRoot,
    'app/src/main/java/com/klasio/app/perception'
  );

  if (fs.existsSync(nativeSrcDir)) {
    fs.mkdirSync(destSrcDir, { recursive: true });
    const files = fs.readdirSync(nativeSrcDir);
    for (const file of files) {
      if (file.endsWith('.kt') || file.endsWith('.java')) {
        fs.copyFileSync(
          path.join(nativeSrcDir, file),
          path.join(destSrcDir, file)
        );
      }
    }
  }

  // 2. Copy ONNX models to android assets
  const nativeModelsDir = path.join(
    projectRoot,
    'native/android/assets/models'
  );
  const destModelsDir = path.join(
    platformRoot,
    'app/src/main/assets/models'
  );

  if (fs.existsSync(nativeModelsDir)) {
    fs.mkdirSync(destModelsDir, { recursive: true });
    const models = fs.readdirSync(nativeModelsDir);
    for (const model of models) {
      if (model.endsWith('.onnx')) {
        fs.copyFileSync(
          path.join(nativeModelsDir, model),
          path.join(destModelsDir, model)
        );
      }
    }
  }

  // 3. Ensure local.properties has sdk.dir if available
  const localPropsPath = path.join(platformRoot, 'local.properties');
  const defaultSdk = '/home/dope/Android/Sdk';
  const sdkDir =
    process.env.ANDROID_HOME ||
    process.env.ANDROID_SDK_ROOT ||
    (fs.existsSync(defaultSdk) ? defaultSdk : null);
  if (sdkDir && !fs.existsSync(localPropsPath)) {
    fs.writeFileSync(localPropsPath, `sdk.dir=${sdkDir}\n`);
  }

  // 4. Ensure JDK 17 with javac is used if default system Java lacks compiler
  const gradlePropsPath = path.join(platformRoot, 'gradle.properties');
  const jdkHome = '/home/dope/.gradle/jdks/eclipse_adoptium-17-amd64-linux.2';
  if (fs.existsSync(jdkHome) && fs.existsSync(gradlePropsPath)) {
    let props = fs.readFileSync(gradlePropsPath, 'utf8');
    if (!props.includes('org.gradle.java.home')) {
      props += `\norg.gradle.java.home=${jdkHome}\n`;
      fs.writeFileSync(gradlePropsPath, props);
    }
  }

  // 5. Ensure ProGuard / R8 rules for ONNX Runtime & VisionCamera
  const proguardPath = path.join(platformRoot, 'app/proguard-rules.pro');
  if (fs.existsSync(proguardPath)) {
    let proguard = fs.readFileSync(proguardPath, 'utf8');
    const rules = [
      '-keep class ai.onnxruntime.** { *; }',
      '-dontwarn ai.onnxruntime.**',
      '-keep class com.klasio.app.perception.** { *; }',
      '-keep class com.mrousavy.camera.** { *; }',
      '-dontwarn com.mrousavy.camera.**',
    ];
    let modified = false;
    for (const rule of rules) {
      if (!proguard.includes(rule)) {
        proguard += `\n${rule}`;
        modified = true;
      }
    }
    if (modified) {
      fs.writeFileSync(proguardPath, proguard);
    }
  }

  return config;
}

const IOS_CANONICAL_MODELS = [
  {
    fileName: 'yunet_2023mar.onnx',
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    size: 232589,
  },
  {
    fileName: 'edgeface_xs.onnx',
    sha256: '9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff',
    size: 7277264,
  },
];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * Keep VisionCamera's Android build using the existing DirectPerceptionModule camera view
 * capture path even though react-native-worklets-core is installed for iOS Frame Processors.
 */
function ensureAndroidFrameProcessorsDisabled(projectBuildGradle) {
  if (projectBuildGradle.includes('VisionCamera_enableFrameProcessors')) {
    return projectBuildGradle;
  }
  const extSnippet = `\next {\n    VisionCamera_enableFrameProcessors = false\n}\n`;
  if (/buildscript\s*\{/.test(projectBuildGradle)) {
    return `${extSnippet}${projectBuildGradle}`;
  }
  return `${projectBuildGradle}${extSnippet}`;
}

const IOS_ONNXRUNTIME_PODSPEC_DIR_SEGMENTS = [
  'modules',
  'klasio-perception',
  'ios',
  'vendor',
  'onnxruntime',
];

function applyOnnxRuntimeMirrorToPodfile(podfileContent, podspecDirRel) {
  const cleanedLines = podfileContent
    .split('\n')
    .filter(
      (line) =>
        !line.includes('$VCEnableFrameProcessors') &&
        !line.includes('Mirrored ONNX Runtime') &&
        !line.includes("pod 'onnxruntime-c'") &&
        !line.includes("pod 'onnxruntime-objc'")
    );

  cleanedLines.unshift('$VCEnableFrameProcessors=true');

  const mirrorSnippet = [
    '  # Mirrored ONNX Runtime 1.20.0 podspecs (SHA-256 pinned GitHub Release assets)',
    `  pod 'onnxruntime-c', :podspec => '${podspecDirRel}/onnxruntime-c.podspec.json'`,
    `  pod 'onnxruntime-objc', :podspec => '${podspecDirRel}/onnxruntime-objc.podspec.json'`,
  ];

  const expoModulesIdx = cleanedLines.findIndex((line) =>
    /^\s*use_expo_modules!\s*$/.test(line)
  );
  if (expoModulesIdx !== -1) {
    cleanedLines.splice(expoModulesIdx + 1, 0, ...mirrorSnippet);
    return cleanedLines.join('\n');
  }

  const targetIdx = cleanedLines.findIndex((line) =>
    /^\s*target\s+['"][^'"]+['"]\s+do\s*$/.test(line)
  );
  if (targetIdx !== -1) {
    cleanedLines.splice(targetIdx + 1, 0, ...mirrorSnippet);
    return cleanedLines.join('\n');
  }

  throw new Error(
    '[withDirectPerception/iOS] Unable to locate Podfile target block to inject ONNX Runtime mirror podspecs'
  );
}

/**
 * Ensure Podfile enables VisionCamera Frame Processors and pins ONNX Runtime 1.20.0
 * podspecs on iOS, and copy canonical ONNX model assets from src/lab/models/ into ios/<ProjectName>/.
 */
async function configureIosPodfileAndModels(config) {
  const projectRoot = config.modRequest.projectRoot;
  const iosRoot = config.modRequest.platformProjectRoot;
  const projectName = config.modRequest.projectName || 'Klasio';

  const vendorPodspecDir = path.join(projectRoot, ...IOS_ONNXRUNTIME_PODSPEC_DIR_SEGMENTS);
  for (const specName of ['onnxruntime-c.podspec.json', 'onnxruntime-objc.podspec.json']) {
    const specPath = path.join(vendorPodspecDir, specName);
    if (!fs.existsSync(specPath)) {
      throw new Error(
        `[withDirectPerception/iOS] Mirrored ONNX Runtime podspec missing at ${specPath}`
      );
    }
  }
  const podspecDirRel = path.relative(iosRoot, vendorPodspecDir).replace(/\\/g, '/');

  // 1. Enable VisionCamera Frame Processors and mirrored ONNX Runtime podspecs in ios/Podfile without touching Android
  const podfilePath = path.join(iosRoot, 'Podfile');
  if (fs.existsSync(podfilePath)) {
    const original = fs.readFileSync(podfilePath, 'utf8');
    const updated = applyOnnxRuntimeMirrorToPodfile(original, podspecDirRel);
    fs.writeFileSync(podfilePath, updated, 'utf8');
  }

  // 2. Copy verified canonical ONNX models into ios/<projectName>/
  const srcModelsDir = path.join(projectRoot, 'src', 'lab', 'models');
  const destAppDir = path.join(iosRoot, projectName);
  fs.mkdirSync(destAppDir, { recursive: true });

  for (const model of IOS_CANONICAL_MODELS) {
    const srcPath = path.join(srcModelsDir, model.fileName);
    if (!fs.existsSync(srcPath)) {
      throw new Error(
        `[withDirectPerception/iOS] Canonical ONNX model missing at ${srcPath}`
      );
    }
    const srcStat = fs.statSync(srcPath);
    const srcSha = sha256File(srcPath);
    if (srcStat.size !== model.size || srcSha !== model.sha256) {
      throw new Error(
        `[withDirectPerception/iOS] Canonical ONNX integrity check failed for ${model.fileName}: size=${srcStat.size} (expected ${model.size}), sha256=${srcSha}`
      );
    }

    const destPath = path.join(destAppDir, model.fileName);
    const needsCopy = !fs.existsSync(destPath) || sha256File(destPath) !== model.sha256;
    if (needsCopy) {
      fs.copyFileSync(srcPath, destPath);
    }
  }

  return config;
}

/**
 * Register copied ONNX models into the Xcode app target's Copy Bundle Resources phase idempotently.
 */
function attachIosModelsToXcodeProject(xcodeConfig) {
  const projectName = xcodeConfig.modRequest.projectName || 'Klasio';
  const project = xcodeConfig.modResults;
  const fileRefs = project.pbxFileReferenceSection() || {};
  const existingPaths = new Set(
    Object.values(fileRefs)
      .filter((entry) => entry && typeof entry === 'object' && entry.path)
      .map((entry) => String(entry.path).replace(/^"|"$/g, ''))
  );

  for (const model of IOS_CANONICAL_MODELS) {
    const relPath = `${projectName}/${model.fileName}`;
    if (!existingPaths.has(relPath) && !existingPaths.has(model.fileName)) {
      IOSConfig.XcodeUtils.addResourceFileToGroup({
        filepath: relPath,
        groupName: projectName,
        project,
        isBuildFile: true,
      });
    }
  }

  return xcodeConfig;
}

const withDirectPerception = (config) => {
  // === Android (Preserved Existing Setup) ===
  // 1. Modify build.gradle
  config = withAppBuildGradle(config, (gradleConfig) => {
    gradleConfig.modResults.contents = addOnnxDependency(
      gradleConfig.modResults.contents
    );
    return gradleConfig;
  });

  // Preserve Android non-frame-processor camera capture path when worklets-core is installed for iOS
  config = withProjectBuildGradle(config, (projectGradleConfig) => {
    projectGradleConfig.modResults.contents = ensureAndroidFrameProcessorsDisabled(
      projectGradleConfig.modResults.contents
    );
    return projectGradleConfig;
  });

  config = withGradleProperties(config, (propsConfig) => {
    propsConfig.modResults = propsConfig.modResults.filter(
      (item) => !(item.type === 'property' && item.key === 'VisionCamera_enableFrameProcessors')
    );
    propsConfig.modResults.push({
      type: 'property',
      key: 'VisionCamera_enableFrameProcessors',
      value: 'false',
    });
    return propsConfig;
  });

  // 2. Modify MainApplication.kt
  config = withMainApplication(config, (appConfig) => {
    appConfig.modResults.contents = modifyMainApplication(
      appConfig.modResults.contents
    );
    return appConfig;
  });

  // 3. Copy Kotlin sources & assets
  config = withDangerousMod(config, [
    'android',
    async (dangerConfig) => {
      await copyNativeFilesAndAssets(dangerConfig);
      return dangerConfig;
    },
  ]);

  // === iOS (Expo Autolinked KlasioPerception + Frame Processors + Bundled ONNX Models) ===
  config = withInfoPlist(config, (plistConfig) => {
    plistConfig.modResults.UIFileSharingEnabled = true;
    plistConfig.modResults.LSSupportsOpeningDocumentsInPlace = true;
    return plistConfig;
  });

  config = withDangerousMod(config, [
    'ios',
    async (dangerConfig) => {
      return await configureIosPodfileAndModels(dangerConfig);
    },
  ]);

  config = withXcodeProject(config, (xcodeConfig) => {
    return attachIosModelsToXcodeProject(xcodeConfig);
  });

  return config;
};

module.exports = createRunOncePlugin(
  withDirectPerception,
  'withDirectPerception',
  '1.0.0'
);
