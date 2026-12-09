import { getApp, getApps, initializeApp } from 'firebase/app';
import {
    browserLocalPersistence,
    getAuth,
    onAuthStateChanged,
    setPersistence,
    signInWithEmailAndPassword,
    signOut
} from 'firebase/auth';
import {
    collection,
    deleteDoc,
    doc,
    getDoc,
    getDocFromCache,
    getDocs,
    getDocsFromCache,
    getFirestore,
    limit,
    onSnapshot,
    orderBy,
    query,
    runTransaction,
    serverTimestamp,
    setDoc,
    where
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';

const firebaseConfig = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY || 'AIzaSyB8jLfFekVckhfzP0WtRp3j0lkk9K7-2dU',
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || 'sctdt-a6bf9.firebaseapp.com',
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || 'sctdt-a6bf9',
    storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || 'sctdt-a6bf9.firebasestorage.app',
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '714742650479',
    appId: import.meta.env.VITE_FIREBASE_APP_ID || '1:714742650479:web:682395660baa0cf6ebdf9a'
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const functions = getFunctions(app, 'asia-southeast1');
const appCheckSiteKey = String(import.meta.env.VITE_FIREBASE_APP_CHECK_SITE_KEY || '').trim();
let appCheck = null;

if (appCheckSiteKey) {
    if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_APP_CHECK_DEBUG === 'true') {
        globalThis.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }
    appCheck = initializeAppCheck(app, {
        provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey),
        isTokenAutoRefreshEnabled: true
    });
} else if (import.meta.env.PROD) {
    console.warn('App Check chưa được khởi tạo: thiếu VITE_FIREBASE_APP_CHECK_SITE_KEY.');
}

setPersistence(auth, browserLocalPersistence).catch((error) => {
    console.warn('Không thể bật Firebase Auth persistence:', error.code || error.message);
});

window.firebaseApp = app;
window.firebaseAuth = auth;
window.firebaseDb = db;
window.firebaseFunctions = functions;
window.initFirebaseApp = () => app;
window.FirebaseSDK = {
    collection,
    deleteDoc,
    doc,
    getDoc,
    getDocFromCache,
    getDocs,
    getDocsFromCache,
    limit,
    onAuthStateChanged,
    onSnapshot,
    orderBy,
    query,
    runTransaction,
    serverTimestamp,
    setDoc,
    signInWithEmailAndPassword,
    signOut,
    where,
    httpsCallable
};

window.dispatchEvent(new Event('firebase-sdk-ready'));

export { app, appCheck, auth, db, firebaseConfig, functions };

