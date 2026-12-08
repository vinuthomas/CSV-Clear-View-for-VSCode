const path = require('path');

const nodeConfig = {
  mode: 'development',
  target: 'node',
  entry: {
    extension: './src/extension.ts'
  },
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: '[name].js',
    libraryTarget: 'commonjs',
  },
  externals: {
    vscode: 'commonjs vscode',
    // Keep alasql out of the bundle — loaded lazily at runtime from node_modules
    // when the user first runs a SQL query.
    alasql: 'commonjs alasql',
  },
  resolve: {
    extensions: ['.ts', '.js'],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [
          {
            loader: 'ts-loader',
          },
        ],
      },
    ],
  },
  devtool: 'nosources-source-map',
};

// Web extension host (vscode.dev, github.dev): a web worker with no Node built-ins
// and no node_modules, so every dependency is bundled, alasql included.
const webConfig = {
  ...nodeConfig,
  target: 'webworker',
  entry: { extension: './src/extension.ts' },
  output: { ...nodeConfig.output, path: path.resolve(__dirname, 'dist', 'web') },
  externals: { vscode: 'commonjs vscode' },
  resolve: {
    extensions: ['.ts', '.js'],
    mainFields: ['browser', 'module', 'main'],
    // src/csvEditor.ts checks for these at run time and falls back to vscode.workspace.fs.
    fallback: { fs: false, os: false },
    // ExcelJS's browser build embeds a full cryptography polyfill (ciphers, elliptic curves),
    // which trips "bundled crypto" scanners. Leave it out: Excel is desktop-only.
    alias: { exceljs: false },
  },
  // One file: a web extension cannot load extra chunks from disk.
  optimization: { splitChunks: false },
  performance: { hints: false },
};

module.exports = [nodeConfig, webConfig];
