'use strict';

const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const { withHarmonyConfig } = require('@expo-harmony/metro-config');

const projectRoot = __dirname;
const isHarmony = process.env.EXPO_HARMONY === '1';
const config = getDefaultConfig(projectRoot);
const sharedRoot = path.resolve(projectRoot, '../mobile-shared');
config.watchFolders = [...(config.watchFolders ?? []), sharedRoot];
config.resolver.extraNodeModules = {
  ...(config.resolver.extraNodeModules ?? {}),
  '@shared': sharedRoot,
};

// M0 说明：node_modules/react-native-screens 现在是完整上游 4.26.2 包，
// package.json 里补了 harmony.alias='react-native-screens' + redirectInternalImports=true，
// RNOH 扫描到后会把 `react-native-screens` 重定向到 @react-native-ohos/react-native-screens；
// 而鸿蒙包内部的 `react-native-screens/src/**` 自引用则由 RNOH 的 redirectInternalImports
// 折回鸿蒙包已有文件，缺失的（HeaderConfig/SearchBar/flags/types 等）会落到上游完整源码。
const merged = withHarmonyConfig(config, {
  enabled: isHarmony,
  projectRoot,
  aliases: {
    react: 'react-harmony',
    // expo-speech-recognition 没有鸿蒙移植，用本地空实现顶替，避免聊天页崩溃。
    // 会话页当前直接引用该 shim；保留别名以兼容其他尚未迁移的调用方。
    'expo-speech-recognition': path.join(projectRoot, 'src/shims/expo-speech-recognition.ts'),
  },
});

// M0 临时兜底：已发布的 @expo-harmony/cli@55.0.36-harmony.3 在 runtime contract 里读取
// resolver.resolveRequest.harmonyRuntime.fixedRuntime，而 @expo-harmony/metro-config@55.0.27-harmony.4
// 只写入 { reactPackage, harmonyPackage }，两者发布版本错位。这里补上该字段以通过校验，
// 仅用于本次可行性验证。
const resolveRequest = merged?.resolver?.resolveRequest;
if (resolveRequest && resolveRequest.harmonyRuntime && !resolveRequest.harmonyRuntime.fixedRuntime) {
  resolveRequest.harmonyRuntime = {
    ...resolveRequest.harmonyRuntime,
    fixedRuntime: {
      reactPackage: resolveRequest.harmonyRuntime.reactPackage,
      harmonyPackage: resolveRequest.harmonyRuntime.harmonyPackage,
    },
  };
}

// tsconfig paths 提供共享 TSX 类型声明；精确运行时入口仍由鸿蒙锁定实现承担。
const runtimeModules = new Map([
  // Shared PNGs need the same asset registry as images inside the shell.
  [merged.transformer.assetRegistryPath, isHarmony
    ? require.resolve('@react-native-oh/react-native-harmony/Libraries/Image/AssetRegistry')
    : require.resolve(merged.transformer.assetRegistryPath)],
  ['react', path.resolve(projectRoot, 'node_modules/react-harmony/index.js')],
  ['react/jsx-runtime', path.resolve(projectRoot, 'node_modules/react-harmony/jsx-runtime.js')],
  ['react/jsx-dev-runtime', path.resolve(projectRoot, 'node_modules/react-harmony/jsx-dev-runtime.js')],
  ['react/compiler-runtime', path.resolve(projectRoot, 'node_modules/react-harmony/compiler-runtime.js')],
  // 共享目录向上查找时看不到本壳 node_modules；精确入口固定到 RNOH，不能指回上游 RN。
  ['react-native', path.resolve(projectRoot, 'node_modules/@react-native-oh/react-native-harmony/index.js')],
]);
const harmonyResolveRequest = merged.resolver.resolveRequest;
const runtimeResolveRequest = (context, moduleName, platform) => {
  const filePath = runtimeModules.get(moduleName);
  if (filePath) return { type: 'sourceFile', filePath };
  if (harmonyResolveRequest) return harmonyResolveRequest(context, moduleName, platform);
  return context.resolveRequest(context, moduleName, platform);
};
if (harmonyResolveRequest?.harmonyRuntime) runtimeResolveRequest.harmonyRuntime = harmonyResolveRequest.harmonyRuntime;
merged.resolver.resolveRequest = runtimeResolveRequest;

module.exports = merged;
