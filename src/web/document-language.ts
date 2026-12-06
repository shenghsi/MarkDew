import { Text } from '@codemirror/state';
import { LanguageDescription, LanguageSupport } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { MarkdownParser } from '@lezer/markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { mathBlockSyntax } from './math-block';
import { reusePlainBlocks, trivialEditField } from './plain-edit-parse';

// Explicit descriptions only. Importing @codemirror/language-data pulls every
// highlighter chunk into the desktop package even when unused at runtime.
export const codeLanguages = [
  LanguageDescription.of({ name: 'C', extensions: ['c', 'h', 'ino'],
    load: () => import('@codemirror/lang-cpp').then(module => module.cpp()) }),
  LanguageDescription.of({ name: 'C++', alias: ['cpp'], extensions: ['cpp', 'c++', 'cc', 'cxx', 'hpp', 'h++', 'hh', 'hxx'],
    load: () => import('@codemirror/lang-cpp').then(module => module.cpp()) }),
  LanguageDescription.of({ name: 'CSS', extensions: ['css'],
    load: () => import('@codemirror/lang-css').then(module => module.css()) }),
  LanguageDescription.of({ name: 'Go', extensions: ['go'],
    load: () => import('@codemirror/lang-go').then(module => module.go()) }),
  LanguageDescription.of({ name: 'HTML', extensions: ['html', 'htm'],
    load: () => import('@codemirror/lang-html').then(module => module.html()) }),
  LanguageDescription.of({ name: 'Java', extensions: ['java'],
    load: () => import('@codemirror/lang-java').then(module => module.java()) }),
  LanguageDescription.of({ name: 'JavaScript', alias: ['js', 'nodejs'], extensions: ['js', 'mjs', 'cjs'],
    load: () => import('@codemirror/lang-javascript').then(module => module.javascript()) }),
  LanguageDescription.of({ name: 'JSON', extensions: ['json'],
    load: () => import('@codemirror/lang-json').then(module => module.json()) }),
  LanguageDescription.of({ name: 'Markdown', extensions: ['md', 'markdown'],
    load: () => import('@codemirror/lang-markdown').then(module => module.markdown()) }),
  LanguageDescription.of({ name: 'Python', extensions: ['py', 'pyw'],
    load: () => import('@codemirror/lang-python').then(module => module.python()) }),
  LanguageDescription.of({ name: 'Rust', extensions: ['rs'],
    load: () => import('@codemirror/lang-rust').then(module => module.rust()) }),
  LanguageDescription.of({ name: 'SQL', extensions: ['sql'],
    load: () => import('@codemirror/lang-sql').then(module => module.sql()) }),
  LanguageDescription.of({ name: 'TypeScript', alias: ['ts'], extensions: ['ts'],
    load: () => import('@codemirror/lang-javascript').then(module => module.javascript({ typescript: true })) }),
  LanguageDescription.of({ name: 'XML', extensions: ['xml', 'xsl', 'xsd'],
    load: () => import('@codemirror/lang-xml').then(module => module.xml()) }),
  LanguageDescription.of({ name: 'YAML', alias: ['yml'], extensions: ['yaml', 'yml'],
    load: () => import('@codemirror/lang-yaml').then(module => module.yaml()) }),
];

function markdownBody() {
  // The wrapper calls the finished parser for the edited slice. markdown()
  // adds the code-fence parser while configuring, so the holder is filled
  // before any document is parsed.
  const parser: { current?: MarkdownParser } = {};
  const support = markdown({
    base: markdownLanguage, codeLanguages, addKeymap: false,
    extensions: [mathBlockSyntax, {
      wrap: (inner, input, fragments, ranges) => reusePlainBlocks(() => parser.current!, inner, input, fragments, ranges),
    }],
  });
  parser.current = support.language.parser as MarkdownParser;
  return support;
}

function withLetterEdit(support: LanguageSupport) {
  const extra = Array.isArray(support.support) ? support.support : [support.support];
  return new LanguageSupport(support.language, [...extra, trivialEditField]);
}

// An opening --- fence at the document start needs the YAML mixed parser, even
// before a closing fence exists. Bare documents skip that wrapper.
export function hasYamlFrontmatter(doc: Text | string): boolean {
  const head = typeof doc === 'string' ? doc.slice(0, Math.min(doc.length, 8))
    : doc.sliceString(0, Math.min(doc.length, 8));
  return head.startsWith('---\n') || head.startsWith('---\r\n');
}

function languageFor(doc: Text | string) {
  return withLetterEdit(hasYamlFrontmatter(doc) ? yamlFrontmatter({ content: markdownBody() }) : markdownBody());
}

// Use when the initial text is known so plain documents skip the YAML wrapper
// (~30% faster 1 MiB parse) while frontmatter documents keep it from first paint.
export function documentLanguageFor(doc: Text | string) {
  return languageFor(doc);
}

// Safe default for call sites without the document text yet. Keeps frontmatter
// capable from the first state. Prefer documentLanguageFor(source) on open.
export function documentLanguage() {
  return withLetterEdit(yamlFrontmatter({ content: markdownBody() }));
}
