module.exports = {
  root: true,
  extends: ['neo/config-backend'],
  parserOptions: { project: './tsconfig.json', tsconfigRootDir: __dirname },
  ignorePatterns: ['build', 'node_modules', 'coverage'],
  rules: {
    // CLI scripts and the dev server are allowed to log.
    'no-console': 'off',
  },
  overrides: [
    {
      // Scripts are dev tools: it may use dev dependencies (in-memory MongoDB).
      files: ['scripts/**/*'],
      rules: { 'import/no-extraneous-dependencies': 'off' },
    },
    {
      files: ['.eslintrc.js', 'jest.config.js'],
      parserOptions: { project: null },
      rules: { 'unicorn/prefer-module': 'off' },
    },
  ],
};
