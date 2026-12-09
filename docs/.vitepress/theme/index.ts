// https://vitepress.dev/guide/custom-theme
import { h } from 'vue';
import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme';

// VitePress custom styles
import './style.css';

// Pinia for state management
import { createPinia } from 'pinia';

// Vue Router (create a minimal router for component compatibility)
import { createRouter, createWebHistory, createMemoryHistory } from 'vue-router';

// Vuetify setup
import 'vuetify/styles';
import '@mdi/font/css/materialdesignicons.css';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';
import { aliases, mdi } from 'vuetify/iconsets/mdi';

// Component library styles
import '@vue-skuilder/courseware/style';
import '@vue-skuilder/common-ui/style';

// Register built-in courseware. As of the courseware tree-shaking refactor,
// `allCourseWare` starts empty; docs embeds (EmbeddedCourse, HeroStudySession)
// resolve view components through this registry, so we eagerly load all
// subcourses + defaultCourse here. See packages/courseware/src/index.ts.
import {
  allCourseWare,
  defaultCourse,
  loadAllSubcourses,
} from '@vue-skuilder/courseware';
if (!allCourseWare.courses.find((c) => c.name === defaultCourse.name)) {
  allCourseWare.courses.push(defaultCourse);
}
// Fire-and-forget: docs embeds initialize lazily on user interaction, so by
// the time a card is rendered the dynamic imports have resolved. enhanceApp
// is sync-friendly; avoid blocking initial page render with `await` here.
void loadAllSubcourses();

// The docs course's gate: a consumer-defined filter, registered the way any app registers one.
// Its strategy document ships in the docs course (docs/course-src/build.mjs).
import { registerNavigator, NavigatorRole } from '@vue-skuilder/db';
import { DocsReadingGate } from './docsCourse/DocsReadingGate';
registerNavigator('docsReadingGate', DocsReadingGate, NavigatorRole.FILTER);

// Import components to register globally
import EmbeddedCourse from './components/EmbeddedCourse.vue';
import HeroStudySession from './components/HeroStudySession.vue';
import EmbeddedFillInEditor from './components/EmbeddedFillInEditor.vue';
import DocsCourse from './components/DocsCourse.vue';
import DocsReadTracker from './docsCourse/DocsReadTracker.vue';

export default {
  extends: DefaultTheme,
  Layout: () => {
    return h(DefaultTheme.Layout, null, {
      // https://vitepress.dev/guide/extending-default-theme#layout-slots
      // Notes which docs pages have been read, for the docs course's gate.
      'doc-after': () => h(DocsReadTracker),
    });
  },
  enhanceApp({ app, router, siteData }) {
    // Create and install Pinia
    const pinia = createPinia();
    app.use(pinia);

    // Create minimal Vue Router for component compatibility
    // Use MemoryHistory for SSR, WebHistory for client
    const vueRouter = createRouter({
      history: typeof window !== 'undefined' ? createWebHistory() : createMemoryHistory(),
      routes: [
        // Minimal route - VitePress handles actual routing
        { path: '/', component: { template: '<div></div>' } },
      ],
    });
    app.use(vueRouter);

    // Configure Vuetify
    const vuetify = createVuetify({
      components,
      directives,
      theme: {
        defaultTheme: 'light',
        themes: {
          light: {
            dark: false,
            colors: {
              primary: '#1976D2',
              secondary: '#424242',
              accent: '#82B1FF',
              error: '#F44336',
              info: '#2196F3',
              success: '#4CAF50',
              warning: '#FF9800',
              background: '#FFFFFF',
              surface: '#FFFFFF',
              'surface-bright': '#FFFFFF',
              'surface-light': '#EEEEEE',
              'surface-variant': '#E3F2FD',
              'on-surface-variant': '#1976D2',
              'primary-darken-1': '#1565C0',
              'secondary-darken-1': '#212121',
              'on-primary': '#FFFFFF',
              'on-secondary': '#FFFFFF',
              'on-background': '#212121',
              'on-surface': '#212121',
            },
          },
          dark: {
            dark: true,
            colors: {
              primary: '#2196F3',
              secondary: '#90A4AE',
              accent: '#82B1FF',
              error: '#FF5252',
              info: '#2196F3',
              success: '#4CAF50',
              warning: '#FFC107',
              background: '#121212',
              surface: '#1E1E1E',
              'surface-bright': '#2C2C2C',
              'surface-light': '#2C2C2C',
              'surface-variant': '#1A237E',
              'on-surface-variant': '#82B1FF',
              'primary-darken-1': '#1976D2',
              'secondary-darken-1': '#546E7A',
              'on-primary': '#000000',
              'on-secondary': '#000000',
              'on-background': '#FFFFFF',
              'on-surface': '#FFFFFF',
            },
          },
        },
      },
      icons: {
        defaultSet: 'mdi',
        aliases,
        sets: {
          mdi,
        },
      },
    });

    // Install Vuetify
    app.use(vuetify);

    // GoatCounter: count.js (config.mts head) only sees the first page load; VitePress
    // navigates client-side after that. This hook doesn't fire for the initial load, so
    // nothing is counted twice. A no-op wherever count.js wasn't loaded.
    if (typeof window !== 'undefined') {
      router.onAfterRouteChange = (href) => {
        const gc = (window as unknown as { goatcounter?: { count?: (v: { path: string }) => void } })
          .goatcounter;
        gc?.count?.({ path: new URL(href, location.origin).pathname });
      };
    }

    // Register global components
    app.component('EmbeddedCourse', EmbeddedCourse);
    app.component('HeroStudySession', HeroStudySession);
    app.component('EmbeddedFillInEditor', EmbeddedFillInEditor);
    app.component('DocsCourse', DocsCourse);
  },
} satisfies Theme;
