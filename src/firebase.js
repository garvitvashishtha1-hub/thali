import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

// Replace this whole block with the firebaseConfig you copied from the Firebase console.
// These values are not secrets. Your data is protected by Firebase security rules.
const firebaseConfig = {
  apiKey: "AIzaSyDa0mR6FClke2Ef90D7morr89y6egi1jl0",
  authDomain: "thali-b4c9b.firebaseapp.com",
  projectId: "thali-b4c9b",
  storageBucket: "thali-b4c9b.firebasestorage.app",
  messagingSenderId: "899969665045",
  appId: "1:899969665045:web:45902c165f4b806741a61c"
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const db = getFirestore(app);
