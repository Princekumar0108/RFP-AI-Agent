import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'] as const;

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({ prompt: 'select_account' });

let isSigningIn = false;
// Keep the OAuth access token strictly in memory (never in localStorage/sessionStorage).
let cachedAccessToken: string | null = null;

export function initAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void,
) {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthFailure?.();
      }
    } else {
      cachedAccessToken = null;
      onAuthFailure?.();
    }
  });
}

export type GoogleSignInOutcome =
  | { status: 'ok'; user: User; accessToken: string }
  | { status: 'cancelled'; message: string }
  | { status: 'error'; message: string };

export async function googleSignIn(): Promise<GoogleSignInOutcome> {
  if (isSigningIn) {
    return { status: 'cancelled', message: 'Sign-in is already open. Complete it in the popup window.' };
  }
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      return {
        status: 'error',
        message: 'Could not obtain Google Sheets permission. Please allow spreadsheet access and try again.',
      };
    }
    cachedAccessToken = credential.accessToken;
    return { status: 'ok', user: result.user, accessToken: cachedAccessToken };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      return {
        status: 'cancelled',
        message: 'Sign-in window was closed before finishing. Click "Sign in with Google" to try again.',
      };
    }
    if (code === 'auth/popup-blocked') {
      return {
        status: 'error',
        message: 'Your browser blocked the Google Sign-In popup. Please allow pop-ups for this page and try again.',
      };
    }
    return {
      status: 'error',
      message:
        (err as { message?: string })?.message ||
        'Google Sign-In could not complete. Please allow pop-ups and try again.',
    };
  } finally {
    isSigningIn = false;
  }
}

export async function getAccessToken(): Promise<string | null> {
  return cachedAccessToken;
}

export function clearAccessToken(): void {
  cachedAccessToken = null;
}

export async function logout(): Promise<void> {
  await auth.signOut();
  cachedAccessToken = null;
}
