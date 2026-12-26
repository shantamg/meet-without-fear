/**
 * Imports each lucide icon from its own file.
 *
 *   import { X } from 'lucide-react-native'  ->  import X from 'lucide-react-native/icons/x'
 *
 * The package's index names about 1,650 icons and Metro does not tree-shake, so one import from it bundles them all.
 * metro.config.js resolves the rewritten path. Names that are not icons (types, createLucideIcon) stay on the index.
 */
const fs = require('fs');

const PACKAGE = 'lucide-react-native';

/** Export name -> icon file, from the package's own ESM index. */
function readIconFiles() {
  const index = fs.readFileSync(require.resolve(PACKAGE).replace(/cjs(?=[\\/][^\\/]+$)/, 'esm'), 'utf8');
  const files = new Map();
  for (const [, names, file] of index.matchAll(/export \{([^}]+)\} from '\.\/icons\/([^']+)\.js'/g)) {
    for (const [, name] of names.matchAll(/default as (\w+)/g)) files.set(name, file);
  }
  if (files.size === 0) throw new Error(`${PACKAGE}: no icons found in its ESM index`);
  return files;
}

module.exports = function lucideIcons({ types: t }) {
  const iconFiles = readIconFiles();
  const iconFileOf = (specifier) =>
    t.isImportSpecifier(specifier) && specifier.importKind !== 'type'
      ? iconFiles.get(specifier.imported.name ?? specifier.imported.value)
      : undefined;

  return {
    name: 'lucide-icons',
    visitor: {
      ImportDeclaration(path) {
        const { node, scope } = path;
        if (node.source.value !== PACKAGE || node.importKind === 'type') return;
        const icons = node.specifiers.filter(iconFileOf);
        if (icons.length === 0) return;

        const imports = icons.map((icon) =>
          t.importDeclaration(
            [t.importDefaultSpecifier(t.identifier(icon.local.name))],
            t.stringLiteral(`${PACKAGE}/icons/${iconFileOf(icon)}`)
          )
        );
        const rest = node.specifiers.filter((specifier) => !icons.includes(specifier));
        if (rest.length > 0) imports.push(t.importDeclaration(rest, node.source));

        for (const specifier of node.specifiers) scope.removeBinding(specifier.local.name);
        for (const added of path.replaceWithMultiple(imports)) scope.registerDeclaration(added);
        // The TypeScript preset drops imports nothing refers to, so the new bindings need their references.
        scope.getProgramParent().crawl();
      },
    },
  };
};
