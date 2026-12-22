import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const testkit = {
  regex: '^@iaser/testkit|(^|/)testkit(/|$)',
  message: 'testkit은 시험에서만 쓴다.',
};
const runner = {
  regex: '^@iaser/runner|(^|/)runner(/|$)',
  message: '실행기와 화면·CLI는 별도 프로세스다. 공통 형식은 @iaser/contract에서 가져온다.',
};

/** 정적 import와 동적 import()를 함께 막는다. */
const restrict = (...patterns) => ({
  'no-restricted-imports': ['error', { patterns }],
  'no-restricted-syntax': [
    'error',
    ...patterns.map(({ regex, message }) => ({
      selector: `ImportExpression[source.value=/${regex.replaceAll('/', '\\u002F')}/]`,
      message,
    })),
  ],
});

export default defineConfig(
  globalIgnores([
    '.claude/',
    '.agents/',
    '.playwright-mcp/',
    'design/',
    'examples/',
    '**/dist/',
    'apps/desktop/src-tauri/',
    'test-results/',
    'playwright-report/',
  ]),
  {
    files: ['**/*.{js,ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },
  {
    files: ['packages/contract/**'],
    rules: restrict({
      regex: '^(?!\\./)',
      message: 'contract는 웹·Node·Deno가 함께 쓰므로 자기 폴더 밖을 import하지 않는다.',
    }),
  },
  { files: ['apps/runner/**'], rules: restrict(testkit) },
  { files: ['apps/{cli,web,desktop}/**'], rules: restrict(testkit, runner) },
);
