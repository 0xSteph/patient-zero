/**
 * Knows the options of programs that can write to a file, so that program-effects.js can tell a file from the value of an
 * option. One that is missing here is no mistake: then every word of the command counts as a file it may change.
 */

/**
 * For each program the options of one letter, and then the long names. `:` stands behind an option with a value, `>` when
 * that value is a file it writes to, `!` when it is a command, and `?` when a value can only stand in the same word. A line
 * that begins with `-` is for programs that do not put letters together and take long names behind one dash too. An option
 * is left out on purpose when it writes a file in a way that is hardly used, starts something that its value does not say,
 * or means different things in two versions.
 */
const PROGRAMS = {
  'cp gcp': 'abdfiHlLnpPrRst:TuvxXZcN archive attributes-only backup? copy-contents debug force interactive link dereference no-clobber no-dereference preserve? no-preserve: parents recursive reflink? remove-destination sparse: strip-trailing-slashes symbolic-link suffix: target-directory: no-target-directory update? verbose one-file-system context? keep-directory-symlink',
  'mv gmv': 'bfinS:t:TuvhZ backup? debug exchange force interactive no-clobber no-copy strip-trailing-slashes suffix: target-directory: no-target-directory update? verbose context',
  ln: 'bdfFhiLnPrsS:t:Tvw backup? directory force interactive logical no-dereference physical relative symbolic suffix: target-directory: no-target-directory verbose',
  install: 'bcCdDg:m:o:pst:TvZ backup? compare context? debug directory group: mode: owner: preserve-context preserve-timestamps strip suffix: target-directory: no-target-directory verbose',
  scp: '346ABCOpqrRTvc:D:F:i:J:l:o!P:S!X:',
  rsync: 'vqcarRbudlLkKHpEAXogtDUNJOSnWxzCFmsPhiy0468e!f:T>B: verbose info: debug: stderr: quiet checksum archive recursive relative backup backup-dir> suffix: update inplace append append-verify dirs old-dirs mkpath links copy-links copy-unsafe-links safe-links munge-links copy-dirlinks keep-dirlinks hard-links perms executability chmod: acls xattrs owner group devices copy-devices specials times atimes open-noatime crtimes omit-dir-times omit-link-times super fake-super sparse preallocate dry-run whole-file checksum-choice: one-file-system block-size: rsh! rsync-path! existing ignore-existing remove-source-files del delete delete-before delete-during delete-delay delete-after delete-excluded ignore-missing-args delete-missing-args ignore-errors force max-delete: max-size: min-size: partial partial-dir> delay-updates prune-empty-dirs numeric-ids usermap: groupmap: chown: timeout: contimeout: ignore-times size-only modify-window: temp-dir> fuzzy compare-dest: copy-dest: link-dest: compress compress-choice: compress-level: skip-compress: cvs-exclude filter: exclude: exclude-from: include: include-from: files-from: from0 protect-args secluded-args old-args address: port: stats 8-bit-output human-readable progress itemize-changes out-format: log-file> log-file-format: password-file: list-only bwlimit: write-batch> only-write-batch> read-batch: protocol: iconv: checksum-seed: ipv4 ipv6',
  'tar gtar bsdtar': 'AcdrtuxkUOGnmpSvwzjJZalhiBPRoMqC:f:T:X:b:I!g>F!N:V: create list extract get append update concatenate diff compare delete directory: file: files-from: exclude: exclude-from: exclude-tag: exclude-vcs exclude-vcs-ignores exclude-caches exclude-backups exclude-ignore: listed-incremental> index-file> level: incremental gzip gunzip ungzip bzip2 xz lzip lzma lzop zstd compress uncompress auto-compress use-compress-program! verbose verify totals? checkpoint? block-number to-stdout keep-old-files keep-newer-files skip-old-files keep-directory-symlink overwrite overwrite-dir unlink-first recursive-unlink remove-files strip-components: transform: xform: same-owner same-permissions preserve-permissions numeric-owner owner: group: mode: mtime: sort: format: posix portability old-archive label: dereference hard-dereference absolute-names one-file-system recursion wildcards wildcards-match-slash anchored ignore-case null newer: after-date: newer-mtime: touch sparse seek acls selinux xattrs ignore-zeros ignore-failed-read multi-volume blocking-factor: record-size: read-full-records force-local warning: quoting-style: full-time utc show-defaults show-transformed-names show-omitted-dirs suffix: backup? occurrence?',
  unzip: 'abCDfjKLMnoqpltuvVWXzZd:x:P:',
  zip: 'r@jmuvqeDXyTgkAJcFz0123456789i:x:b:n:P: recurse-paths junk-paths move update verbose quiet exclude: include: encrypt no-extra symlinks test delete freshen grow password:',
  rm: 'dfiIrRvPxW dir force interactive? one-file-system preserve-root? recursive verbose',
  rmdir: 'pv parents verbose ignore-fail-on-non-empty',
  tee: 'aip append ignore-interrupts output-error?',
  touch: 'acfhmd:r:t: date: time: reference:',
  truncate: 'cor:s: io-blocks reference: size:',
  'chmod chown chgrp': 'cfvhHLPRrwxXst changes silent quiet verbose dereference preserve-root recursive reference: from:',
  'sed gsed': 'nErsuzbi?e:f: quiet silent debug expression: file: follow-symlinks in-place? posix regexp-extended separate sandbox unbuffered null-data zero-terminated line-length: binary',
  'awk gawk mawk': 'bcCghIkMnNOPrsStVF:v:f:e:E:i: field-separator: assign: file: source: exec: include: characters-as-bytes traditional gen-pot csv non-decimal-data use-lc-numeric bignum posix re-interval sandbox lint? copyright',
  sort: 'bcCdfghiMmnrRsuVzk:o>S:t:T: batch-size: buffer-size: check? debug dictionary-order field-separator: files0-from: general-numeric-sort human-numeric-sort ignore-case ignore-leading-blanks ignore-nonprinting key: merge month-sort numeric-sort output> parallel: random-sort random-source: reverse sort: stable temporary-directory: unique version-sort zero-terminated',
  uniq: 'cdDiuzf:s:w: count repeated all-repeated? skip-fields: ignore-case skip-chars: unique zero-terminated check-chars: group?',
  base64: 'dDib:w:o> decode ignore-garbage wrap: break: input: output>',
  jo: 'aBbDensphvVd:f:o>',
  tree: 'adfxlRqNQpsughDFiJXCASnUrtvcL:H:P:I:T:o> filelimit: charset: filesfirst dirsfirst sort: du prune matchdirs ignore-case inodes device timefmt: si gitignore gitfile: info infofile: fromfile metafirst noreport',
  less: 'aAcCeEfFgGiIJKLmMnNqQrRsSuUwWX~b:h:j:k:p:P:t:T:x:y:z:D:o>O> chop-long-lines line-numbers raw-control-chars quit-if-one-screen quit-at-eof ignore-case pattern: log-file> LOG-FILE> squeeze-blank-lines tabs: window: mouse',
  ncdu: 'xrqe012o>f:X: exclude: exclude-from: exclude-caches exclude-kernfs extended one-file-system apparent-size si color: follow-symlinks',
  xxd: '- a autoskip b bits C capitalize c: cols: d e E EBCDIC g: groupsize: i include l: len: n: name: o: p ps postscript plain r revert R: s: seek: u uppercase v',
  xmllint: '- o> output> format pretty: noout valid postvalid schema: relaxng: schematron: dtdvalid: dtdvalidfpi: dtdattr dropdtd xpath: encode: recover noent nonet nowarning nocdata noblanks nsclean xinclude html htmlout xmlout stream sax walker timing repeat huge quiet copy debug shell catalogs path: maxmem: c14n',
  yq: 'eCMPNnjrycSRvVo:p:I:f:w: exit-status colors expression: from-file: front-matter: header-preprocess indent: input-format: output-format: prettyPrint null-input nul-output unwrapScalar tojson string-interpolation verbose arg: argjson: slurpfile: rawfile: args jsonargs raw-output raw-input compact-output slurp join-output sort-keys tab yaml-output yaml-roundtrip width: xml-output toml-output',
  curl: 'aBfgGiIjJklLMnNOpqRsSvV0123456#A:b:c>C:d:D>e:E:F:h?H:K:m:o:P:Q:r:t:T:u:U:w:x:X:y:Y:z: alt-svc> anyauth append basic cacert: capath: cert: cert-type: ciphers: compressed config: connect-timeout: connect-to: continue-at: cookie: cookie-jar> create-dirs crlf data: data-ascii: data-binary: data-raw: data-urlencode: digest disable dns-servers: doh-url: dump-header> etag-compare: etag-save> fail fail-early fail-with-body form: form-string: get globoff head header: hsts> http0.9 http1.0 http1.1 http2 http2-prior-knowledge http3 include insecure interface: ipv4 ipv6 json: junk-session-cookies keepalive-time: key: key-type: libcurl> limit-rate: list-only location location-trusted max-filesize: max-redirs: max-time: negotiate netrc netrc-file: netrc-optional next noproxy: ntlm oauth2-bearer: output: output-dir: parallel parallel-immediate parallel-max: pass: path-as-is pinnedpubkey: post301 post302 post303 progress-bar proto: proto-default: proto-redir: proxy: proxy-user: proxy-header: proxy-insecure quote: range: rate: raw referer: remote-header-name remote-name remote-name-all remote-time remove-on-error request: request-target: resolve: retry: retry-all-errors retry-connrefused retry-delay: retry-max-time: show-error silent socks5: socks5-hostname: speed-limit: speed-time: ssl ssl-reqd stderr> tcp-nodelay tls-max: tlsv1 tlsv1.0 tlsv1.1 tlsv1.2 tlsv1.3 trace> trace-ascii> trace-time unix-socket: upload-file: url: url-query: user: user-agent: verbose write-out:',
  wget: 'bcdEFHhkKLmNpqrSvVxn?a>A:B:D:i:I:l:o>O:P:Q:R:t:T:U:w:X: accept: accept-regex: adjust-extension append-output> auth-no-challenge background base: body-data: body-file: ca-certificate: ca-directory: certificate: compression: config: connect-timeout: content-disposition content-on-error continue convert-links cut-dirs: debug delete-after directories directory-prefix: dns-timeout: domains: exclude-directories: exclude-domains: follow-ftp follow-tags: force-directories force-html ftp-password: ftp-user: header: hsts-file: http-password: http-user: https-only ignore-case ignore-length include-directories: inet4-only inet6-only input-file: keep-session-cookies level: limit-rate: load-cookies: local-encoding: max-redirect: method: mirror output-document: output-file> page-requisites password: post-data: post-file: private-key: progress: protocol-directories proxy? proxy-password: proxy-user: quiet quota: random-wait read-timeout: recursive referer: reject: reject-regex: rejected-log> relative report-speed: restrict-file-names: retry-connrefused retry-on-http-error: save-cookies> save-headers secure-protocol: server-response show-progress span-hosts spider start-pos: timeout: timestamping tries: trust-server-names user: user-agent: verbose wait: waitretry: warc-file>',
  aria2c: 'cqVd:o:j:s:x:k:i:l>Z:t:m:U:M: allow-overwrite? auto-file-renaming? check-certificate? checksum: conditional-get? connect-timeout: console-log-level: continue? dir: file-allocation: header: http-user: http-passwd: input-file: log> log-level: lowest-speed-limit: max-concurrent-downloads: max-connection-per-server: max-download-limit: max-overall-download-limit: max-tries: min-split-size: out: quiet? referer: retry-wait: save-cookies> save-session> seed-time: seed-ratio: server-stat-of> show-console-readout? split: summary-interval: timeout: user-agent:',
  strace: 'cCdfFhiknNqrtTuvVwxyYzZo>e:E:p:P:s:S:a:b:I:O:X:U: output> attach: trace: env: string-limit: summary summary-only follow-forks seccomp-bpf quiet? syscall-times? absolute-timestamps? relative-timestamps? decode-fds? decode-pids? successful-only failed-only',
  time: 'apqvVlho>f: append portability quiet verbose format: output>',

  // Checkers. With an option that lets them repair what they check, they are handled as programs that nobody knows.
  eslint: 'hvc:f:o> cache cache-file> cache-location> cache-strategy: color concurrency: config: debug env: env-info error-on-unmatched-pattern exit-on-fatal-error ext: flag: format: global: ignore-path: ignore-pattern: inline-config inspect-config max-warnings: output-file> parser: parser-options: pass-on-no-patterns plugin: print-config: quiet report-unused-disable-directives report-unused-disable-directives-severity: report-unused-inline-configs: resolve-plugins-relative-to: rule: rulesdir: stats stdin stdin-filename: warn-ignored',
  prettier: 'clu arrow-parens: bracket-same-line cache cache-location> cache-strategy: check color config: config-precedence: debug-check editorconfig embedded-language-formatting: end-of-line: experimental-ternaries file-info: find-config-path: html-whitespace-sensitivity: ignore-path: ignore-unknown insert-pragma jsx-single-quote list-different log-level: loglevel: object-wrap: parser: plugin: print-width: prose-wrap: quote-props: require-pragma semi single-attribute-per-line single-quote stdin-filepath: support-info tab-width: trailing-comma: use-tabs vue-indent-script-and-style with-node-modules',
  biome: 'h assist-enabled: changed colors: config-path: diagnostic-level: error-on-warnings files-ignore-unknown: formatter-enabled: json log-kind: log-level: linter-enabled: max-diagnostics: only: reporter: since: skip: staged stdin-file-path: summary use-server vcs-enabled: verbose',
  stylelint: 'hvqc:f:o>s: allow-empty-input aei cache cache-location> cache-strategy: color config: config-basedir: custom-formatter: custom-syntax: disable-default-ignores formatter: ignore-disables ignore-path: ignore-pattern: max-warnings: output-file> print-config quiet quiet-deprecation-warnings report-descriptionless-disables report-invalid-scope-disables report-needless-disables report-unscoped-disables stdin stdin-filename: syntax: validate',
  jsonlint: 'cqstpV:e: compact quiet sort-keys indent: validate: environment: pretty-print comments trailing-commas mode:',
  ajv: 's:d:r:m:c:o> all-errors? allow-union-types? changes: code-es5? code-lines? code-optimize? coerce-types? data: discriminator? errors: inline-refs? loop-enum: loop-required: messages? multiple-of-precision: output> remove-additional? spec: strict? strict-required? strict-schema? strict-tuples? strict-types? unicode-regexp? use-defaults? validate-formats? verbose?',
  'check-jsonschema': 'hqvo: base-uri: builtin-schema: check-metaschema color: data-transform: default-filetype: disable-formats: fill-defaults force-filetype: format-regex: output-format: quiet regex-variant: schemafile: traceback-mode: verbose',
  cspell: 'hvusc:e:r: cache cache-location> cache-strategy: color config: dot exclude: exit-code fail-fast file: file-list: files: gitignore gitignore-root: issues language-id: legacy locale: must-find-files progress quiet relative reporter: root: show-context show-suggestions silent summary unique validate-directives verbose words-only',
  markdownlint: 'hVdjqsc:i:p:r:o> config: configPointer: disable: dot enable: ignore: ignore-path: json output> quiet rules: stdin',
  'markdownlint-cli2': 'h config: configPointer: globs',
  dprint: 'Vhc:L: allow-no-files config: config-discovery: excludes: incremental? list-different log-level: plugins: staged verbose',
  oxlint: 'hVqc:f:A:D:W: allow: config: deny: deny-warnings disable-nested-config format: ignore ignore-path: ignore-pattern: import-plugin jest-plugin jsx-a11y-plugin max-warnings: nextjs-plugin print-config promise-plugin quiet react-plugin rules silent threads: tsconfig: type-aware type-check vitest-plugin warn: with-nursery',
  ruff: 'hVenqvso> cache-dir: check color: config: diff exclude: exit-non-zero-on-fix exit-zero extend-exclude: extend-fixable: extend-ignore: extend-per-file-ignores: extend-select: extension: fixable: force-exclude ignore: ignore-noqa isolated line-length: output-file> output-format: per-file-ignores: preview quiet range: respect-gitignore select: show-files show-fixes show-settings silent statistics stdin-filename: target-version: unfixable: verbose',
};

const COMMON = 'Verbose Debug ErrorAction: WarningAction: InformationAction: ProgressAction: ErrorVariable: WarningVariable: InformationVariable: OutVariable: OutBuffer: PipelineVariable: WhatIf Confirm vb db ea: wa: infa: ev: wv: iv: ov: ob: pv: wi cf';
const FILE = 'Path: LiteralPath: PSPath: LP:';
const ITEM = `${FILE} Filter: Include: Exclude: Force Credential: UseTransaction`;
const WEB = 'Uri: OutFile: Method: CustomMethod: Headers: Body: Form: ContentType: UserAgent: TimeoutSec: UseBasicParsing WebSession: SessionVariable: UseDefaultCredentials Credential: Certificate: CertificateThumbprint: Authentication: Token: MaximumRedirection: MaximumRetryCount: RetryIntervalSec: Proxy: ProxyCredential: ProxyUseDefaultCredentials NoProxy TransferEncoding: InFile: PassThru Resume SkipCertificateCheck SkipHeaderValidation SkipHttpErrorCheck HttpVersion: SslProtocol: DisableKeepAlive AllowUnencryptedAuthentication';
/** The same for PowerShell, where the letter case does not matter. The common ones come on top. */
const CMDLETS = {
  'copy-item cpi copy cp': `${ITEM} Destination: Container Recurse PassThru`,
  'move-item mi move mv': `${ITEM} Destination: PassThru`,
  'remove-item ri del erase rd rmdir rm': `${ITEM} Recurse Stream:`,
  'rename-item rni ren': 'Path: LiteralPath: PSPath: LP: NewName: PassThru Force Credential: UseTransaction',
  'new-item ni': 'Path: Name: ItemType: Type: Value: Target: Force Credential: UseTransaction',
  'set-content sc add-content ac': `${ITEM} Value: Encoding: Stream: PassThru NoNewline AsByteStream`,
  'clear-content clc': `${ITEM} Stream:`,
  'out-file': `FilePath: ${FILE} Encoding: Append Force NoClobber NoOverwrite Width: NoNewline InputObject:`,
  'tee-object tee': `FilePath: ${FILE} Append Encoding: Variable: InputObject:`,
  'export-csv': `${FILE} InputObject: Force NoClobber NoOverwrite Encoding: Append Delimiter: UseCulture NoTypeInformation IncludeTypeInformation NTI ITI UseQuotes: QuoteFields: NoHeader`,
  'export-clixml': `${FILE} InputObject: Force NoClobber NoOverwrite Encoding: Depth:`,
  'compress-archive': `${FILE} DestinationPath: CompressionLevel: PassThru Update Force`,
  'expand-archive': `${FILE} DestinationPath: Force PassThru`,
  'invoke-webrequest iwr curl wget invoke-restmethod irm': `${WEB} FollowRelLink MaximumFollowRelLink: ResponseHeadersVariable: StatusCodeVariable:`,
  'start-bitstransfer': 'Source: Destination: Asynchronous Authentication: Credential: Description: Dynamic DisplayName: Priority: ProxyUsage: RetryInterval: RetryTimeout: Suspended TransferType: TransferPolicy:',
};

const byName = (table) => new Map(Object.entries(table).flatMap(([names, options]) => names.split(' ').map((name) => [name, options])));
const [OF_PROGRAMS, OF_CMDLETS] = [byName(PROGRAMS), byName(CMDLETS)];

/** Each option with its sign: `:`, `>`, `!`, `?` or nothing. */
const signs = (options) => new Map(options.map((o) => /^(.+?)([:>!?]?)$/.exec(o).slice(1)));
const tables = new Map();
function tableOf(options, isCmdlet) {
  if (!tables.has(options)) {
    const [letters, ...names] = isCmdlet ? ['', ...`${options} ${COMMON}`.toLowerCase().split(' ')] : `${options} help version`.split(' ');
    const long = signs(names);
    tables.set(options, { isCmdlet, long, names: [...long.keys()], short: letters === '-' ? null : signs(letters.match(/[^:>!?][:>!?]?/g) ?? []) });
  }
  return tables.get(options);
}

/** The option with this name, or the only one that starts like it. PowerShell and most others take that too. */
function named({ long, names }, start) {
  if (long.has(start)) return start;
  const like = names.filter((name) => name.startsWith(start));
  return like.length === 1 ? like[0] : undefined;
}

/**
 * The options in one word, and where a value begins in it. Null when one of them is not known.
 * @returns {Array<{ name: string, sign: string, from: number }>|null}
 */
function optionsIn(text, table) {
  // `-Name:value`. Windows also takes a long dash for a dash.
  const [, dashes, start, is] = (table.isCmdlet ? /^([-\u2013-\u2015])(\w+)(:|$)/ : /^(--?)([\w.-]+)(=|$)/).exec(text) ?? [];
  const name = start && (dashes === '--' || !table.short || table.isCmdlet) ? named(table, table.isCmdlet ? start.toLowerCase() : start) : undefined;
  const end = is ? dashes.length + start.length + 1 : 0;
  // The value of `-Path: x` is still the next word.
  if (name) return [{ name: `${table.isCmdlet || name.length === 1 ? '-' : '--'}${name}`, sign: table.long.get(name), from: table.isCmdlet && end === text.length ? 0 : end }];
  if (table.isCmdlet) return null;
  if (text.startsWith('--')) return /^--no-[a-z-]+$/.test(text) ? [{ name: text, sign: '', from: 0 }] : null;
  const out = [];
  for (let at = 1; at < text.length; at += 1) {
    const sign = (table.short ?? table.long).get(text[at]);
    if (sign === undefined || !(table.short || sign)) return null;
    // `-o=x` is `-o x` for many that are not written in C.
    out.push({ name: `-${text[at]}`, sign, from: sign && at + 1 < text.length ? at + (text[at + 1] === '=' ? 2 : 1) : 0 });
    if (sign) break;
  }
  return out;
}

const STARTS_ANOTHER = /^(?:strace|time)$/;
const part = (word, from) => ({ ...word, text: word.text.slice(from), path: word.path.slice(from) });

function read(words, table, name) {
  const out = { words: [], writes: [], starts: [], sure: true };
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (w.text === '--') {
      out.words.push(...words.slice(i));
      break;
    }
    const isOption = /^[-\u2013-\u2015]./.test(w.text) && !(table.isCmdlet && /^-[\d.]/.test(w.text));
    // What stands behind the program that these start belongs to that one.
    if (!isOption && STARTS_ANOTHER.test(name)) break;
    const options = isOption ? optionsIn(w.text, table) : [];
    out.sure &&= options !== null;
    if (!options?.length) out.words.push(w);
    for (const { name, sign, from } of options ?? []) {
      const takes = /[:>!]/.test(sign);
      const glued = from > 0 ? part(w, from) : undefined;
      // `-i.bak` and `--backup=x` stay one word.
      const more = sign === '?' && glued ? [name.startsWith('--') ? '=' : '', glued] : ['', { text: '', path: '' }];
      out.words.push({ text: name + more[0] + more[1].text, path: name + more[0] + more[1].path, inner: [], takes });
      const value = takes ? (glued ?? words[(i += 1)]) : undefined;
      if (value) out.words.push(value);
      // `strace -o '|tee x'`
      if (value && (sign === '!' || (sign === '>' && /^[|!]/.test(value.text)))) out.starts.push(value.text);
      else if (value && sign === '>' && value.text !== '-') out.writes.push(value.path);
    }
  }
  return out;
}

/** `tar xfC a.tar dir` is `tar -x -f a.tar -C dir`. */
function unbundled(words, { short }) {
  if (!/^[a-zA-Z]+$/.test(words[0]?.text ?? '')) return words;
  const values = words.slice(1);
  return [...[...words[0].text].flatMap((c) => [{ ...words[0], text: `-${c}`, path: `-${c}` }, ...(/[:>!]/.test(short.get(c)) ? values.splice(0, 1) : [])]), ...values];
}

/**
 * The words behind a program, with each of its options by itself, under its full name and with `takes` when the next word
 * is its value. A name such as `cp` can be the one of a shell or the one of PowerShell. When the words fit both, both count.
 * @param {string} name of the program
 * @param {Array<{ text: string, path: string }>} words
 * @returns {Array<{ words: Array<{ text: string, path: string, takes?: boolean }>, writes: string[], starts: string[], sure: boolean }>} for each
 *   way to read them: the words, the files that options name for writing, the commands in options, and whether every option is known
 */
export function readOptions(name, words) {
  const all = [[OF_PROGRAMS, false], [OF_CMDLETS, true]].filter(([of]) => of.has(name)).map(([of, isCmdlet]) => tableOf(of.get(name), isCmdlet)).map((table) => read(/tar$/.test(name) ? unbundled(words, table) : words, table, name));
  const sure = all.filter((r) => r.sure);
  if (all.length === 0) return [{ words, writes: [], starts: [], sure: true }];
  return sure.length > 0 ? sure : all;
}
