<template>
  <v-card>
    <v-card-title v-if="!loginRoute" class="text-h5 bg-grey-lighten-2">Log In</v-card-title>

    <v-card-text>
      <v-form onsubmit="return false;" @submit.prevent="login">
        <v-text-field
          id=""
          v-model="identifier"
          autofocus
          name="username"
          label="Username or email"
          prepend-icon="mdi-account-circle"
        ></v-text-field>
        <v-text-field
          v-model="password"
          prepend-icon="mdi-lock"
          name="password"
          hover="Show password input"
          label="Enter your password"
          hint=""
          min="0"
          :append-icon="passwordVisible ? 'mdi-eye-off' : 'mdi-eye'"
          :type="passwordVisible ? 'text' : 'password'"
          @click:append="() => (passwordVisible = !passwordVisible)"
        ></v-text-field>

        <v-snackbar v-model="badLoginAttempt" location="bottom right" :timeout="errorTimeout">
          {{ errorMessage }}
          <v-btn color="pink" variant="text" @click="badLoginAttempt = false">Close</v-btn>
        </v-snackbar>

        <div class="d-flex flex-column align-start">
          <div class="mb-2">
            <v-btn class="mr-2" type="submit" :loading="awaitingResponse" :color="buttonStatus.color">
              <v-icon start>mdi-lock-open</v-icon>
              Log In
            </v-btn>
            <router-link v-if="loginRoute" to="signup">
              <v-btn variant="text">Create New Account</v-btn>
            </router-link>
            <v-btn v-else variant="text" @click="toggle">Create New Account</v-btn>
          </div>

          <slot name="forgot-password">
            <!-- Default: always show forgot password link -->
            <a
              href="#"
              class="text-caption text-decoration-none"
              @click.prevent="handleForgotPassword"
            >
              Forgot password?
            </a>
          </slot>
        </div>
      </v-form>
    </v-card-text>
  </v-card>
</template>

<script lang="ts" setup>
import { ref, computed } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { alertUser } from '../SnackbarService';
import { log } from '@vue-skuilder/common';
import { Status } from '@vue-skuilder/common';
import type { UserDBInterface } from '@vue-skuilder/db';
import { getCurrentUser, useAuthStore } from '../../stores/useAuthStore';
import { useConfigStore } from '../../stores/useConfigStore';
import { resolveLoginIdentifier } from '../../services/authAPI';

// Define props
interface Props {
  redirectTo?: string;
}

const props = withDefaults(defineProps<Props>(), {
  redirectTo: '/study'
});

// Define emits for toggle, cleanup, and forgot password
const emit = defineEmits<{
  toggle: [];
  loginSuccess: [redirectPath: string];
  forgotPassword: [];
}>();

const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();
const configStore = useConfigStore();

// Holds a username OR an email address (see login()).
const identifier = ref('');
const password = ref('');
const passwordVisible = ref(false);
const awaitingResponse = ref(false);
const badLoginAttempt = ref(false);
const errorTimeout = ref(7000);
const errorMessage = ref('Username or password was incorrect.');

// Shown when the email→username resolver is unreachable (route missing / 5xx /
// network) rather than when credentials are actually wrong. Telling the two
// apart matters: "wrong password" sends the user to re-check what is in fact
// correct, and hides a real backend outage.
const BAD_CREDENTIALS_MSG = 'Username or password was incorrect.';
const LOGIN_UNAVAILABLE_MSG =
  'Login is temporarily unavailable. Please try again in a moment.';
// The login server itself didn't answer: most often the device is offline.
const LOGIN_UNREACHABLE_MSG = "Couldn't reach the server. Check your connection and try again.";
const user = ref<UserDBInterface | undefined>(undefined);

const loginRoute = computed(() => route.name === 'login');

const buttonStatus = computed(() => ({
  color: badLoginAttempt.value ? 'error' : 'success',
  text: badLoginAttempt.value ? 'Try again' : 'Log In',
}));

const initBadLogin = (message: string = BAD_CREDENTIALS_MSG) => {
  errorMessage.value = message;
  badLoginAttempt.value = true;

  alertUser({
    text: message,
    status: Status.error,
    timeout: errorTimeout.value,
  });
  setTimeout(() => {
    badLoginAttempt.value = false;
  }, errorTimeout.value);
};

const login = async () => {
  awaitingResponse.value = true;
  log('Starting login attempt');
  log(`Login attempt for identifier: ${identifier.value}`);

  try {
    log('Attempting to get User instance');
    // #172 starting point - why is the pre-existing _user being referenced here?
    user.value = await getCurrentUser();
    log('Got User instance, attempting login');

    // Couch _session authenticates by username only. When the identifier is an
    // email, resolve it to the account username first — server-side and gated
    // on the correct password, so it can't be used to enumerate accounts. A
    // plain username is passed straight through.
    let loginName = identifier.value;
    if (identifier.value.includes('@')) {
      const resolved = await resolveLoginIdentifier(identifier.value, password.value);
      if (!resolved.ok || !resolved.username) {
        // 401 is the server's uniform "real auth failure" code; anything else
        // (404 = route not deployed, 5xx, or no status = network) means the
        // resolver is unavailable, not that the credentials were wrong.
        if (resolved.status === 401) {
          log('Email identifier did not resolve: invalid credentials');
          initBadLogin();
        } else {
          log(`Email login unavailable (resolver error: ${resolved.error ?? 'network'})`);
          initBadLogin(LOGIN_UNAVAILABLE_MSG);
        }
        awaitingResponse.value = false;
        return;
      }
      loginName = resolved.username;
    }

    if (!user.value) throw new Error('[UserLogin] No current user');
    // login() reports a refused or failed login in its result rather than
    // throwing, so check it: going on would treat the failure as a login.
    const result = await user.value.login(loginName, password.value);
    if (!result.ok) {
      if (result.reason === 'unreachable') {
        log(`Login failed: server unreachable (${result.error ?? 'no detail'})`);
        initBadLogin(LOGIN_UNREACHABLE_MSG);
      } else {
        log('Login failed: invalid credentials');
        initBadLogin();
      }
      awaitingResponse.value = false;
      return;
    }
    log('Login successful');

    // load user config
    log('Initializing user config');
    configStore.init();
    log('User config initialized');

    // set login state
    log('Setting authentication state');
    authStore.loginAndRegistration.loggedIn = true;
    log(`Authentication state set, redirecting to: ${props.redirectTo}`);
    
    // Emit success event for cleanup
    emit('loginSuccess', props.redirectTo);
    
    router.push(props.redirectTo);
    log('Login and redirect complete');
  } catch (e) {
    // entry #186
    log('Login attempt failed');
    log(`Login error details: ${JSON.stringify(e)}`);
    console.log(`login error: ${JSON.stringify(e)}`);
    // - differentiate response
    // - return better message to UI
    log('Initiating bad login feedback');
    initBadLogin();
  }

  log('Resetting awaiting response state');
  awaitingResponse.value = false;
};


const toggle = () => {
  log('Toggling registration / login forms.');
  emit('toggle');
};

const handleForgotPassword = () => {
  log('Forgot password clicked');
  // If on login route, navigate directly
  if (loginRoute.value) {
    router.push('/request-reset');
  } else {
    // Otherwise, emit event for parent to handle (e.g., modal context)
    emit('forgotPassword');
  }
};
</script>

<style lang="css" scoped>
.login {
  max-width: 650px;
}
</style>
