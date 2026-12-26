import tailwindcssAnimate from 'tailwindcss-animate';

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ['selector', '[data-theme="dark"]'],
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          '"Inter Variable"',
          '"Inter"',
          '"HarmonyOS Sans SC"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          'system-ui',
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          'sans-serif',
        ],
        mono: [
          '"JetBrains Mono Variable"',
          '"JetBrains Mono"',
          '"Cascadia Mono"',
          '"Cascadia Code"',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'monospace',
        ],
      },
      colors: {
        /* ===============================================================
         * MD3 × NotebookLM Semantic Color Roles
         * =============================================================== */
        'app-canvas': 'var(--app-canvas-main)',
        'app-card-tonal': 'var(--app-card-tonal)',
        'on-surface': {
          DEFAULT: 'var(--md-sys-color-on-surface)',
          variant: 'var(--md-sys-color-on-surface-variant)',
        },
        outline: {
          DEFAULT: 'var(--md-sys-color-outline)',
          variant: 'var(--md-sys-color-outline-variant)',
        },
        'inverse-surface': 'var(--md-sys-color-inverse-surface)',
        'inverse-on-surface': 'var(--md-sys-color-inverse-on-surface)',
        'inverse-primary': 'var(--md-sys-color-inverse-primary)',
        'md-scrim': 'var(--md-sys-color-scrim)',

        primary: {
          DEFAULT: 'var(--md-sys-color-primary)',
          container: 'var(--md-sys-color-primary-container)',
        },
        'on-primary': {
          DEFAULT: 'var(--md-sys-color-on-primary)',
          container: 'var(--md-sys-color-on-primary-container)',
        },

        secondary: {
          DEFAULT: 'var(--md-sys-color-secondary)',
          container: 'var(--md-sys-color-secondary-container)',
        },
        'on-secondary': {
          DEFAULT: 'var(--md-sys-color-on-secondary)',
          container: 'var(--md-sys-color-on-secondary-container)',
        },

        tertiary: {
          DEFAULT: 'var(--md-sys-color-tertiary)',
          container: 'var(--md-sys-color-tertiary-container)',
        },
        'on-tertiary': {
          DEFAULT: 'var(--md-sys-color-on-tertiary)',
          container: 'var(--md-sys-color-on-tertiary-container)',
        },

        'on-warning': {
          DEFAULT: 'var(--md-sys-color-on-warning)',
          container: 'var(--md-sys-color-on-warning-container)',
        },

        error: {
          DEFAULT: 'var(--md-sys-color-error)',
          container: 'var(--md-sys-color-error-container)',
        },
        'on-error': {
          DEFAULT: 'var(--md-sys-color-on-error)',
          container: 'var(--md-sys-color-on-error-container)',
        },

        log: {
          bg: 'var(--md-log-bg)',
          header: 'var(--md-log-header)',
          fg: 'var(--md-log-fg)',
          muted: 'var(--md-log-muted)',
          info: 'var(--md-log-info)',
          success: 'var(--md-log-success)',
          warning: 'var(--md-log-warning)',
          error: 'var(--md-log-error)',
        },

        /* ===============================================================
         * Hybrid Surface / Warning + Legacy Aliases (Phase 0~2 Transition)
         * =============================================================== */
        surface: {
          DEFAULT: 'hsl(var(--surface))',
          base: 'var(--md-sys-color-surface)',
          container: {
            DEFAULT: 'var(--md-sys-color-surface-container)',
            lowest: 'var(--md-sys-color-surface-container-lowest)',
            low: 'var(--md-sys-color-surface-container-low)',
            high: 'var(--md-sys-color-surface-container-high)',
            highest: 'var(--md-sys-color-surface-container-highest)',
          },
        },
        warning: {
          DEFAULT: 'hsl(var(--warning))',
          soft: 'hsl(var(--warning-soft))',
          ink: 'hsl(var(--warning-ink))',
          container: 'var(--md-sys-color-warning-container)',
        },
        ink: 'hsl(var(--ink))',
        body: 'hsl(var(--body))',
        faint: 'hsl(var(--faint))',
        canvas: 'hsl(var(--canvas))',
        soft: 'hsl(var(--soft))',
        line: 'hsl(var(--line))',
        scrim: 'hsl(var(--scrim))',
        brand: {
          DEFAULT: 'hsl(var(--brand))',
          dark: 'hsl(var(--brand-dark))',
          soft: 'hsl(var(--brand-soft))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          soft: 'hsl(var(--accent-soft))',
          ink: 'hsl(var(--accent-ink))',
        },
        success: {
          DEFAULT: 'hsl(var(--success))',
          soft: 'hsl(var(--success-soft))',
          ink: 'hsl(var(--success-ink))',
        },
        danger: {
          DEFAULT: 'hsl(var(--danger))',
          soft: 'hsl(var(--danger-soft))',
          ink: 'hsl(var(--danger-ink))',
        },
        terminal: {
          DEFAULT: 'hsl(var(--terminal))',
          border: 'hsl(var(--terminal-border))',
          ink: 'hsl(var(--terminal-ink))',
          muted: 'hsl(var(--terminal-muted))',
        },
      },
      boxShadow: {
        xs: 'var(--shadow-xs)',
        card: 'var(--shadow-card)',
        lift: 'var(--shadow-lift)',
        'md-1': 'var(--md-sys-elevation-1)',
        'md-2': 'var(--md-sys-elevation-2)',
        'md-3': 'var(--md-sys-elevation-3)',
      },
      spacing: {
        '4.5': '1.125rem',
      },
      borderRadius: {
        'md-xs': 'var(--md-sys-shape-xs)',
        'md-sm': 'var(--md-sys-shape-sm)',
        'md-md': 'var(--md-sys-shape-md)',
        'md-lg': 'var(--md-sys-shape-lg)',
        'md-xl': 'var(--md-sys-shape-xl)',
        'md-dialog': 'var(--md-sys-shape-dialog)',
        xl: '12px',
        '2xl': '16px',
      },
      transitionTimingFunction: {
        'md-emphasized': 'var(--md-sys-motion-emphasized)',
        'md-decel': 'var(--md-sys-motion-emphasized-decel)',
        'md-accel': 'var(--md-sys-motion-emphasized-accel)',
      },
      keyframes: {
        'stagger-up': {
          from: { opacity: '0', transform: 'translateY(12px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'pop-in': {
          from: { opacity: '0', transform: 'scale(0.98)' },
          to: { opacity: '1', transform: 'scale(1)' },
        },
      },
      animation: {
        'stagger-up': 'stagger-up 0.5s cubic-bezier(0.22, 1, 0.36, 1) both',
        'fade-in': 'fade-in 0.25s ease-out both',
        'pop-in': 'pop-in 0.3s cubic-bezier(0.22, 1, 0.36, 1) both',
      },
    },
  },
  plugins: [tailwindcssAnimate],
};
