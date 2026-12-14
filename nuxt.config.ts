// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  // Keep development debugging; avoid large production source-map builds on shared hosting.
  sourcemap: { server: process.env.NODE_ENV !== 'production', client: process.env.NODE_ENV !== 'production' },
  // Register the recorder explicitly: adding a server plugin to an already
  // running dev session must trigger a config reload, not just add its GET UI.
  nitro: { sourceMap: process.env.NODE_ENV !== 'production', plugins: ['~~/server/plugins/activity-history.ts'] },
  css: [
    '~~/assets/css/base.css',
    '~~/assets/css/theme.css',
    '~~/assets/css/components.css',
    '~~/assets/css/auth.css',
    '~~/assets/css/dashboard.css',
    '~~/assets/css/payroll-processing.css',
    '~~/assets/css/interactions.css'
  ],
  runtimeConfig: {
    jwtSecret: process.env.JWT_SECRET,
    appUrl: process.env.APP_URL || 'http://localhost:3000',
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    gmailUser: process.env.GMAIL_USER,
    gmailAppPassword: process.env.GMAIL_APP_PASSWORD,
    public: {
      googleClientId: process.env.GOOGLE_CLIENT_ID
    }
  }
})
