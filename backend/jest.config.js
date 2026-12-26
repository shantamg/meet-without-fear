module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  // tsconfig.test.json sets isolatedModules, so ts-jest only strips types here.
  // `npm run check` type-checks the tests.
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {
      useESM: true,
      tsconfig: 'tsconfig.test.json',
      diagnostics: { ignoreCodes: [151001] }
    }]
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  transformIgnorePatterns: ['node_modules/(?!(yaml|@langchain|langchain)/)'],
  extensionsToTreatAsEsm: ['.ts', '.tsx'],
  moduleNameMapper: {
    '^@sentry/node$': '<rootDir>/src/__tests__/sentry-stub.ts',
    '^@meet-without-fear/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1'
  },
  setupFilesAfterEnv: ['<rootDir>/src/__tests__/setup.ts'],
  setupFiles: ['<rootDir>/src/__tests__/env.ts'],
  testTimeout: 15000,
  clearMocks: true,
  restoreMocks: true,
  // detectOpenHandles is left off because it forces every suite into one process.
  // Pass --detectOpenHandles to debug a hang.
  // Silence console output during tests - use --verbose flag to see console output when debugging
  silent: true
};
