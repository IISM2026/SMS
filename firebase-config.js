/* =====================================================================
   firebase-config.js  -  ONE shared Firebase connection
   ---------------------------------------------------------------------
   Reuse this exact file in any other standalone HTML tool (other GitHub
   Pages paths / repositories) to talk to the same Firestore database:

       import { db, auth, collection, onSnapshot } from './firebase-config.js';

   ===================== EDIT ONLY THIS BLOCK ==========================
   1. Firebase console -> Project settings -> Your apps -> Web app ->
      copy the firebaseConfig values here.
   2. Put the Gmail address that may edit data in ADMIN_EMAIL
      (lower-case; it must also be written in firestore.rules).
   ===================================================================== */

export const firebaseConfig = {
  apiKey: "AIzaSyAls_-nDMobuqLurB_Kgxpk9iudYJG8lxE",
  authDomain: "iism-data.firebaseapp.com",
  projectId: "iism-data",
  storageBucket: "iism-data.firebasestorage.app",
  messagingSenderId: "705493146086",
  appId: "1:705493146086:web:52dd8fda283d54acbc1e27"
};

export const ADMIN_EMAIL = 'ahmadthesecretary@gmail.com';

/* ===================== END OF EDITABLE BLOCK ======================= */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-app.js';
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, setDoc, updateDoc, deleteDoc, writeBatch, onSnapshot, getDocs, getDoc
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js';

/** False while the placeholder values above are still in place (app then runs in offline demo mode). */
export const IS_CONFIGURED =
  !!firebaseConfig.apiKey && !/^YOUR_/i.test(firebaseConfig.apiKey) && !/^YOUR_/i.test(firebaseConfig.projectId);

export const app = initializeApp(firebaseConfig);

// Persistent local cache keeps repeat visits cheap: after the first load only changed
// documents are read from the server (important for the Firestore free-tier read quota).
let _db;
try {
  _db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
  });
} catch (e) {
  _db = getFirestore(app);
}
export const db = _db;
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

/** True only for the verified Google account whose e-mail equals ADMIN_EMAIL. */
export function isAdminUser(user) {
  return !!(user && user.email && user.emailVerified !== false &&
    user.email.toLowerCase() === String(ADMIN_EMAIL).toLowerCase());
}

export {
  collection, doc, setDoc, updateDoc, deleteDoc, writeBatch, onSnapshot, getDocs, getDoc,
  signInWithPopup, signOut, onAuthStateChanged
};
