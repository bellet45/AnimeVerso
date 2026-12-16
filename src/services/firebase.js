import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut as fbSignOut } from 'firebase/auth';
import { getFirestore, doc, setDoc, getDoc, onSnapshot } from 'firebase/firestore';

// 1. Firebase configuration using credentials provided by the user
const firebaseConfig = {
  apiKey: "AIzaSyBrN4Z-wR1sjnOKLl1wUAHmZVoLKvJ3kl4",
  authDomain: "animeverso.firebaseapp.com",
  projectId: "animeverso",
  storageBucket: "animeverso.firebasestorage.app",
  messagingSenderId: "768020960298",
  appId: "1:768020960298:web:399f030d26232934481f53"
};

let app = null;
let auth = null;
let db = null;
let isFirebaseEnabled = false;

// 2. Safely initialize Firebase (if keys are missing, fall back to LocalStorage mode)
if (firebaseConfig.apiKey) {
  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    isFirebaseEnabled = true;
    console.log("🔥 Firebase initialized successfully!");
  } catch (error) {
    console.warn("⚠️ Failed to initialize Firebase. Falling back to local storage:", error.message);
  }
} else {
  console.log("ℹ️ No Firebase API Key found in environment variables. Running in LocalStorage-only mode.");
}

const googleProvider = isFirebaseEnabled ? new GoogleAuthProvider() : null;

// 3. Auth Actions
export const signInWithGoogle = async () => {
  if (!isFirebaseEnabled) {
    console.warn("Firebase is disabled. Google Login is unavailable.");
    throw new Error("Servicio de Firebase no configurado.");
  }
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (error) {
    console.error("Error signing in with Google:", error);
    throw error;
  }
};

export const logoutUser = async () => {
  if (!isFirebaseEnabled) return;
  try {
    await fbSignOut(auth);
  } catch (error) {
    console.error("Error signing out:", error);
  }
};

// 4. Firestore Synchronization (supports partial field updates so actions never overwrite unrelated arrays)
export const saveUserData = async (uid, data) => {
  if (!isFirebaseEnabled || !db || !uid || !data) return false;
  try {
    const userDocRef = doc(db, 'users', uid);
    const payload = {
      updatedAt: new Date().toISOString()
    };
    if (Array.isArray(data.favorites)) payload.favorites = data.favorites;
    if (Array.isArray(data.history)) payload.history = data.history;
    if (Array.isArray(data.continueWatching)) payload.continueWatching = data.continueWatching;
    if (Array.isArray(data.tombstones)) payload.tombstones = data.tombstones.slice(0, 500);

    await setDoc(userDocRef, payload, { merge: true });
    return true;
  } catch (error) {
    console.error("Error saving user data to Firestore:", error);
    return false;
  }
};

export const getUserData = async (uid) => {
  if (!isFirebaseEnabled || !db || !uid) return null;
  try {
    const userDocRef = doc(db, 'users', uid);
    const docSnap = await getDoc(userDocRef);
    if (docSnap.exists()) {
      return docSnap.data();
    }
    return null;
  } catch (error) {
    console.error("Error reading user data from Firestore:", error);
    return null;
  }
};

export const subscribeToUserData = (uid, onData) => {
  if (!isFirebaseEnabled || !db || !uid) return () => {};
  const userDocRef = doc(db, 'users', uid);
  return onSnapshot(
    userDocRef,
    (docSnap) => {
      if (docSnap.exists()) {
        onData(docSnap.data());
      }
    },
    (error) => {
      console.error("Error in Firestore real-time listener:", error);
    }
  );
};

export { auth, db, isFirebaseEnabled };
