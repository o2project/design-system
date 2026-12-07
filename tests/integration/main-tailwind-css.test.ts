import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/postcss';
import postcss, { type AtRule, type Container, type Root, type Rule } from 'postcss';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '../..');
const distDir = path.join(rootDir, 'dist');
const tailwindCssPath = path.join(distDir, 'main.tailwind.css');

function isDarkMedia(node: Container): boolean {
  return (
    node.type === 'atrule' &&
    (node as AtRule).name === 'media' &&
    (node as AtRule).params === '(prefers-color-scheme: dark)'
  );
}

function hasAncestor(node: Container, predicate: (ancestor: Container) => boolean): boolean {
  let current = node.parent;
  while (current) {
    if (predicate(current as Container)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function collectRootColorVars(root: Root): { light: Map<string, string>; dark: Map<string, string> } {
  const light = new Map<string, string>();
  const dark = new Map<string, string>();

  root.walkDecls(/^--color-/, (decl) => {
    const rule = decl.parent as Rule;
    if (rule.type !== 'rule' || !rule.selectors.includes(':root')) {
      return;
    }
    const target = hasAncestor(rule, isDarkMedia) ? dark : light;
    target.set(decl.prop, decl.value);
  });

  return { light, dark };
}

function findUtilityDeclValue(root: Root, className: string, prop: string): string | undefined {
  let value: string | undefined;
  root.walkRules(`.${className}`, (rule) => {
    rule.walkDecls(prop, (decl) => {
      value = decl.value;
    });
  });
  return value;
}

void describe('dist/main.tailwind.css integration test', () => {
  let content: string;

  before(() => {
    content = readFileSync(tailwindCssPath, 'utf-8');
  });

  void describe('header comments', () => {
    void it('should contain DO NOT EDIT MANUALLY warning', () => {
      assert.ok(content.includes('DO NOT EDIT MANUALLY'));
    });

    void it('should contain build command reference', () => {
      assert.ok(content.includes('npm run build'));
    });
  });

  void describe('global colors', () => {
    const colorGroups = ['Red', 'Green', 'Blue', 'Yellow', 'Monotone'];
    const shades = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];

    for (const group of colorGroups) {
      void it(`should have ${group} color group comment`, () => {
        assert.ok(content.includes(`/* Global Colors - ${group} */`));
      });

      for (const shade of shades) {
        const varName = `--color-${group.toLowerCase()}-${shade}`;
        void it(`should have ${varName} with oklch value`, () => {
          const regex = new RegExp(`${varName}:\\s*oklch\\([^)]+\\)`);
          assert.ok(regex.test(content), `${varName} should be defined with oklch value`);
        });
      }
    }
  });

  void describe('semantic tokens', () => {
    void it('should have semantic tokens comment', () => {
      assert.ok(content.includes('/* Semantic Tokens */'));
    });

    void it('should have neutral-white as #ffffff', () => {
      assert.ok(content.includes('--color-neutral-white: #ffffff'));
    });

    void it('should have neutral-black as #000000', () => {
      assert.ok(content.includes('--color-neutral-black: #000000'));
    });
  });

  void describe('compiled with Tailwind CSS v4', () => {
    const utilityClasses = ['bg-primary-main', 'text-neutral-text', 'bg-blue-600'];

    let scanBaseDir: string;
    let compiled: Root;
    let expected: { light: Map<string, string>; dark: Map<string, string> };

    before(async () => {
      // Scanning an empty directory instead of the repository keeps the generated utilities
      // limited to `@source inline()`, independent of class names that appear in repository files.
      scanBaseDir = mkdtempSync(path.join(tmpdir(), 'design-system-tailwind-'));
      const input = [
        `@import ${JSON.stringify(tailwindCssPath)};`,
        `@source inline(${JSON.stringify(utilityClasses.join(' '))});`,
      ].join('\n');

      const result = await postcss([tailwindcss({ base: scanBaseDir, optimize: false })]).process(input, {
        from: path.join(scanBaseDir, 'input.css'),
      });
      compiled = result.root;

      const mainCss = postcss.parse(readFileSync(path.join(distDir, 'main.css'), 'utf-8'));
      expected = collectRootColorVars(mainCss);
    });

    after(() => {
      rmSync(scanBaseDir, { recursive: true, force: true });
    });

    void it('bg-primary-main sets background-color to var(--color-primary-main)', () => {
      assert.strictEqual(
        findUtilityDeclValue(compiled, 'bg-primary-main', 'background-color'),
        'var(--color-primary-main)',
      );
    });

    void it('text-neutral-text sets color to var(--color-neutral-text)', () => {
      assert.strictEqual(findUtilityDeclValue(compiled, 'text-neutral-text', 'color'), 'var(--color-neutral-text)');
    });

    void it('bg-blue-600 sets background-color to var(--color-blue-600)', () => {
      assert.strictEqual(findUtilityDeclValue(compiled, 'bg-blue-600', 'background-color'), 'var(--color-blue-600)');
    });

    void it('light mode values of used tokens match dist/main.css', () => {
      const { light } = collectRootColorVars(compiled);
      for (const name of ['--color-primary-main', '--color-neutral-text', '--color-blue-600']) {
        assert.strictEqual(light.get(name), expected.light.get(name), name);
      }
    });

    void it('dark mode values of every semantic token match dist/main.css', () => {
      const { dark } = collectRootColorVars(compiled);
      assert.ok(expected.dark.size > 0, 'dist/main.css should define dark mode tokens');
      assert.deepStrictEqual(Object.fromEntries(dark), Object.fromEntries(expected.dark));
    });

    void it('dark mode values live in the theme layer so unlayered overrides by consumers win', () => {
      const darkMediaRules: AtRule[] = [];
      compiled.walkAtRules('media', (atRule) => {
        if (isDarkMedia(atRule)) {
          darkMediaRules.push(atRule);
        }
      });

      assert.ok(darkMediaRules.length > 0, 'dark mode media query should be emitted');
      for (const atRule of darkMediaRules) {
        const insideThemeLayer = hasAncestor(
          atRule,
          (node) => node.type === 'atrule' && (node as AtRule).name === 'layer' && (node as AtRule).params === 'theme',
        );
        assert.ok(insideThemeLayer, `${atRule.toString()} should be inside @layer theme`);
      }
    });
  });
});
