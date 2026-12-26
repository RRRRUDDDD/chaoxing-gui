import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';

export default [
  { ignores: ['dist'] },
  js.configs.recommended,
  reactHooks.configs.flat.recommended,
  {
    files: ['**/*.{js,jsx}'],
    plugins: {
      'jsx-a11y': jsxA11y,
    },
    languageOptions: {
      ecmaVersion: 'latest',
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      'jsx-a11y/no-autofocus': 'warn',
    },
  },
  {
    // Legacy components scheduled for Radix UI / MD3 replacement in Phase 1~3.
    // Keep new modules strictly enforced at error level while avoiding lint noise during migration.
    files: [
      'src/components/CloseChoiceDialog.jsx',
      'src/components/CourseSelection.jsx',
      'src/components/FaceVerifyModal.jsx',
      'src/components/ui/ConfirmDialog.jsx',
      'src/components/ui/Label.jsx',
      'src/components/ai/**/*.jsx',
    ],
    rules: {
      'jsx-a11y/label-has-associated-control': 'warn',
      'jsx-a11y/no-noninteractive-element-interactions': 'warn',
      'jsx-a11y/no-noninteractive-tabindex': 'warn',
      'jsx-a11y/no-static-element-interactions': 'warn',
    },
  },
  {
    files: ['**/*.test.{js,jsx}'],
    languageOptions: { globals: { ...globals.node } },
  },
];
