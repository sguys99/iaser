import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const testkit = {
  regex: '^@iaser/testkit|(^|/)testkit(/|$)',
  message: 'testkit은 시험에서만 쓴다.',
};
const apps = ['runner', 'cli', 'web', 'desktop'];
/** 다른 앱의 패키지 이름과, 위 폴더로 올라가 다른 앱으로 들어가는 상대 경로. */
const otherApps = (self) => {
  const names = apps.filter((name) => name !== self).join('|');
  return {
    regex: `^@iaser/(${names})(/|$)|^(?=\\.)(.*/)?\\.\\./(.*/)?(${names})(/|$)`,
    message: '앱은 서로 별도 프로세스다. 공통 형식은 @iaser/contract에서 가져온다.',
  };
};

/**
 * 정적 import, 동적 import()와 타입의 import()를 함께 막는다.
 * shortcut: import.meta.resolve와 eslint-disable 주석은 막지 못한다. 실제로 쓰이면 규칙을 더한다.
 */
const restrict = (...patterns) => ({
  'no-restricted-imports': ['error', { patterns }],
  'no-restricted-syntax': [
    'error',
    ...patterns.map(({ regex, message }) => ({
      selector: `:matches(ImportExpression, TSImportType)[source.value=/${regex.replaceAll('/', '\\u002F')}/]`,
      message,
    })),
    {
      selector: "ImportExpression[source.type!='Literal']",
      message: '경계를 검사할 수 있도록 import() 경로는 따옴표 문자열로 쓴다.',
    },
    {
      selector:
        "ImportSpecifier[imported.name='createRequire'], MemberExpression[property.name='createRequire']",
      message: 'createRequire는 패키지 경계 검사를 피하므로 쓰지 않는다.',
    },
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
    files: ['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },
  {
    files: ['packages/contract/**'],
    rules: restrict({
      regex: '^(?!\\./)|/\\.\\.(/|$)',
      message: 'contract는 웹·Node·Deno가 함께 쓰므로 자기 폴더 밖을 import하지 않는다.',
    }),
  },
  ...apps.map((app) => ({ files: [`apps/${app}/**`], rules: restrict(testkit, otherApps(app)) })),
);
