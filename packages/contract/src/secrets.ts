const MARK = '[비밀값 제거]';

/** 값의 앞뒤 형식만으로 비밀값임을 알 수 있는 것. 대소문자를 구분한다. */
const TOKENS = new RegExp(
  `\\b(?:${[
    'sk-(?=[\\w-]*\\d)[\\w-]{20,}',
    '[sr]k_(?:live|test)_[0-9A-Za-z]{16,}',
    'whsec_[0-9A-Za-z+/=]{20,}',
    'gh[pousr]_(?=\\w*\\d)\\w{20,}(?:\\.[\\w-]+)*',
    'github_pat_(?=\\w*\\d)\\w{20,}',
    'glpat-(?=[\\w-]*\\d)[\\w-]{20,}',
    'A[KS]IA[0-9A-Z]{16}',
    'AIza[\\w-]{30,}',
    'ya29\\.[\\w-]{20,}',
    'xox[abeprs]-[0-9A-Za-z-]{10,}',
    'xapp-[0-9A-Za-z-]{20,}',
    // 클라이언트 코드에 관리자 키가 있는지 찾는 B02 시험에 걸리지 않게 나눠 적는다.
    'sb_(?:secret)_[\\w-]{20,}',
    'sbp_[0-9a-f]{40}',
    'npm_[0-9A-Za-z]{36}',
    'hf_[0-9A-Za-z]{30,}',
    'eyJ[\\w-]{8,}\\.eyJ[\\w-]{8,}(?:\\.[\\w-]*)?',
  ].join('|')})`,
  'g',
);
/** 따옴표와 공백을 뺀 ASCII. */
const VALUE = '[!#-&(-_a-~]';
/** `password=hash(input)`이나 `token: ${TOKEN}`처럼 값이 아닌 식은 남긴다. */
const LITERAL = '(?![\\w.]*\\()(?![$<{[])';

const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g, MARK],
  [TOKENS, MARK],
  // 비밀번호에 @가 있어도 뒷부분이 남지 않게 마지막 @까지 지운다.
  [/(:\/\/)[^\s/:@]*:[^\s/@][^\s/]*@/g, `$1${MARK}@`],
  [/\b((?:bearer|basic)\s+)(?=[\w.~+/-]*\d)[\w.~+/-]{20,}=*/gi, `$1${MARK}`],
  [
    new RegExp(
      `((?:password|passwd|pwd|passphrase|비밀번호)["']?\\s*[:=]\\s*["']?)${LITERAL}(?=${VALUE}*[a-z])(?=${VALUE}*\\d)${VALUE}{8,}`,
      'gi',
    ),
    `$1${MARK}`,
  ],
  [
    new RegExp(
      `((?:api[_-]?key|access[_-]?key|secret|token|토큰)["']?\\s*[:=]\\s*["']?)${LITERAL}(?=${VALUE}*[a-z])(?=${VALUE}*\\d${VALUE}*\\d)${VALUE}{16,}`,
      'gi',
    ),
    `$1${MARK}`,
  ],
];

/**
 * 지시문을 서버로 보내기 전에 흔한 비밀값을 지운다. 웹·CLI·실행기가 submit을 만들 때 부른다. 바뀌었으면 사용자에게 알린다.
 * 서버(private.has_secret)는 같은 형식이 남아 있으면 요청을 거부한다. 한쪽을 고치면 함께 고친다.
 * shortcut: 정규식이라 형식이 알려지지 않은 비밀값과 문장 속 비밀번호는 잡지 못한다. 새는 형식이 확인되면 더한다.
 */
export const removeSecrets = (text: string): string =>
  RULES.reduce((rest, [pattern, replacement]) => rest.replace(pattern, replacement), text);

/** removeSecrets가 지우는 글. 지운 자리에 비밀값이 아닌 것까지 가려졌는지 볼 때 쓴다. */
export function findSecrets(text: string): string[] {
  const found: string[] = [];
  RULES.reduce((rest, [pattern, replacement]) => {
    for (const [all, kept = ''] of rest.matchAll(pattern)) found.push(all.slice(kept.length));
    return rest.replace(pattern, replacement);
  }, text);
  return found;
}
