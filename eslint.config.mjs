export default [
  {
    ignores: ['node_modules/**', 'coverage/**', 'public/vendor/**'],
  },
  {
    files: ['server.js', 'config/**/*.js', 'middleware/**/*.js', 'routes/**/*.js', 'services/**/*.js', 'scripts/**/*.js', 'test/**/*.js', 'database/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
            Headers: 'readonly',
      URL: 'readonly',
  console: 'readonly',
  process: 'readonly',
  require: 'readonly',
  module: 'readonly',
  __dirname: 'readonly',
  Buffer: 'readonly',
  fetch: 'readonly',
  AbortSignal: 'readonly',
  AbortController: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
},
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-unreachable': 'error',
      'no-constant-condition': 'warn',
    },
  },
];

