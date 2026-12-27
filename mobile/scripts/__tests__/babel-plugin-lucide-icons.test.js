/**
 * @jest-environment node
 *
 * babel.config.js turns this plugin off under Jest, where 'lucide-react-native' is mocked as a whole. So these tests
 * run it directly, and check every icon the app imports through the same resolver Metro uses.
 */
/* eslint-env jest, node */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { parseSync, transformSync } = require('@babel/core');

const lucideIcons = require('../babel-plugin-lucide-icons');

const MOBILE = path.resolve(__dirname, '../..');
const PACKAGE = 'lucide-react-native';
const SYNTAX = { configFile: false, babelrc: false, parserOpts: { plugins: ['typescript', 'jsx'] } };

const rewrite = (source) => transformSync(source, { ...SYNTAX, plugins: [lucideIcons] }).code;

describe('the rewrite', () => {
  it.each([
    ['a named import', `import { X } from 'lucide-react-native';`, `import X from "lucide-react-native/icons/x";`],
    [
      'an aliased named import',
      `import { X as Close } from 'lucide-react-native';`,
      `import Close from "lucide-react-native/icons/x";`,
    ],
    [
      'an old name of a renamed icon',
      `import { Edit3 } from 'lucide-react-native';`,
      `import Edit3 from "lucide-react-native/icons/pen-line";`,
    ],
    [
      'an inline type among values',
      `import { X, type LucideIcon, type Star, Check } from 'lucide-react-native';`,
      [
        `import X from "lucide-react-native/icons/x";`,
        `import Check from "lucide-react-native/icons/check";`,
        `import { type LucideIcon, type Star } from 'lucide-react-native';`,
      ].join('\n'),
    ],
    [
      'a name that is not an icon, which stays on the package',
      `import { X, createLucideIcon, NoSuchIcon } from 'lucide-react-native';`,
      [
        `import X from "lucide-react-native/icons/x";`,
        `import { createLucideIcon, NoSuchIcon } from 'lucide-react-native';`,
      ].join('\n'),
    ],
  ])('handles %s', (_name, source, expected) => {
    expect(rewrite(source)).toBe(expected);
  });

  it.each([
    ['a type-only declaration', `import type { LucideIcon, X } from 'lucide-react-native';`],
    ['a namespace import', `import * as Icons from 'lucide-react-native';`],
    ['a default import', `import Lucide from 'lucide-react-native';`],
    ['a re-export', `export { X, Check as Tick } from 'lucide-react-native';`],
    ['only names that are not icons', `import { createLucideIcon, NoSuchIcon } from 'lucide-react-native';`],
    ['another package', `import { X } from 'some-other-icons';`],
  ])('leaves %s as it is', (_name, source) => {
    expect(rewrite(source)).toBe(source);
  });
});

describe('the app build', () => {
  it('applies the rewrite with the whole production Babel config, and keeps the icon JSX uses', () => {
    // In plain Node: Jest's resolver cannot load everything the Expo preset requires.
    const source = `import { X as Close, type LucideIcon } from 'lucide-react-native';
      export const Button = (props: { icon?: LucideIcon }) => <Close {...props} />;`;
    const options = {
      cwd: MOBILE,
      filename: path.join(MOBILE, 'src/components/Sample.tsx'),
      configFile: path.join(MOBILE, 'babel.config.js'),
      babelrc: false,
      caller: { name: 'metro', bundler: 'metro', platform: 'ios' },
    };
    const code = execFileSync(
      process.execPath,
      [
        '-e',
        'const [source, options] = JSON.parse(process.argv[1]);' +
          'process.stdout.write(require("@babel/core").transformSync(source, options).code);',
        JSON.stringify([source, options]),
      ],
      { cwd: MOBILE, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production', BABEL_ENV: 'production' } }
    );
    expect(code).toMatch(/["']lucide-react-native\/icons\/x["']/);
    expect(code).not.toMatch(/["']lucide-react-native["']/);
  });
});

describe('every icon the app imports', () => {
  const sourceFiles = ['src', 'app'].flatMap((dir) =>
    fs
      .readdirSync(path.join(MOBILE, dir), { recursive: true })
      .filter((file) => /\.[jt]sx?$/.test(file) && !file.includes('__tests__'))
      .map((file) => path.join(MOBILE, dir, file))
      .filter((file) => fs.readFileSync(file, 'utf8').includes(PACKAGE))
  );

  /** [imported name, local name, source] of each value import from the package or one of its icon files. */
  const valueImports = (source) =>
    parseSync(source, SYNTAX)
      .program.body.filter(
        (node) =>
          node.type === 'ImportDeclaration' && node.importKind !== 'type' && node.source.value.startsWith(PACKAGE)
      )
      .flatMap((node) =>
        node.specifiers
          .filter((specifier) => specifier.importKind !== 'type')
          .map((specifier) => [specifier.imported?.name, specifier.local.name, node.source.value])
      );

  /** Export name -> icon file, read from the package's ESM index with a parser instead of the plugin's pattern. */
  const esmDir = path.join(path.dirname(require.resolve(PACKAGE)), '../esm');
  const indexFiles = new Map(
    parseSync(fs.readFileSync(path.join(esmDir, `${PACKAGE}.js`), 'utf8'), SYNTAX)
      .program.body.filter((node) => node.type === 'ExportNamedDeclaration' && node.source)
      .flatMap((node) =>
        node.specifiers.map((specifier) => [specifier.exported.name, path.join(esmDir, node.source.value)])
      )
  );

  const { resolveRequest } = require('../../metro.config').resolver;
  const context = {
    resolveRequest: (_context, name) => {
      throw new Error(`${name} fell through to the default resolver`);
    },
  };

  it('finds the imports', () => {
    expect(sourceFiles.length).toBeGreaterThan(0);
  });

  it.each(sourceFiles.map((file) => [path.relative(MOBILE, file), file]))('%s', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8');
    const rewritten = new Map(valueImports(rewrite(source)).map(([, local, from]) => [local, from]));

    for (const [imported, local] of valueImports(source)) {
      for (const platform of ['ios', 'android', 'web']) {
        const { type, filePath } = resolveRequest(context, rewritten.get(local), platform);
        expect({ imported, type, filePath }).toEqual({
          imported,
          type: 'sourceFile',
          filePath: indexFiles.get(imported),
        });
        expect(fs.existsSync(filePath)).toBe(true);
      }
    }
  });
});
