module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/test/**/*.test.ts'],
  resetModules: true,
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
  },
  collectCoverageFrom: ['src/handlers/analytics/*.ts'],
  coverageThreshold: {
    global: { branches: 80, functions: 90, lines: 90, statements: 90 },
  },
    moduleNameMapper: {
    '^@aws-sdk/credential-provider-node$':
      '<rootDir>/test/__mocks__/@aws-sdk/credential-provider-node.ts',
  },
};
