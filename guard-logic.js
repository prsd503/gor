import { auth, authenticatedFetch } from "./app.js";
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";

const API_BASE = (window.OWL_API_BASE || 'https://us-central1-finder-owl.cloudfunctions.net/api');
const NG_HEADERS = { 'ngrok-skip-browser-warning': 'true' };
// The guard's society, as the server's id when it sends one: an id is one
// document read on the server, a display name means searching every society.
// assignedSocietyName is only for messages.
let assignedSociety = "";
let assignedSocietyName = "";
let societyIsId = false;

// Only addresses registered in Firestore `guards` may use this portal, and only
// for their own guard profile. Checked before Firebase auth (so no session is
// created for a stranger) and again after sign-in through the API.
const NOT_GUARD_MESSAGE = "This email is not registered as a security guard. Ask your society admin to add you as a guard, or sign in with your guard email.";
const ADMIN_NOT_GUARD_MESSAGE = "This email is registered as a society admin, not a guard. Please use the Admin portal to sign in.";

function isPlausibleEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Returns 'admin' | 'master' | 'guard' | null. A failed lookup returns null so
// the caller stays on the sign-in card instead of guessing.
async function lookupStaffRole(email) {
    const res = await authenticatedFetch(`${API_BASE}/auth/staff-role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
    });
    if (!res.ok) throw new Error(`Staff check failed (${res.status})`);
    const data = await res.json().catch(() => ({}));
    return data && data.role ? String(data.role) : null;
}

window.OwGuardAuth = { lookupStaffRole, isPlausibleEmail, NOT_GUARD_MESSAGE, ADMIN_NOT_GUARD_MESSAGE };

window.closeModal = () => { document.getElementById('customModal').style.display = 'none'; };
window.showModal = (msg) => {
    // textContent, not innerText: the message must be real text in every
    // renderer (jsdom, older WebViews), not only in browsers that lay out.
    document.getElementById('modalMessage').textContent = msg;
    document.getElementById('customModal').style.display = 'flex';
};

// Mobile menu toggle is handled by menu.js

function setSignedOutView() {
    const login = document.getElementById('login-section');
    const portal = document.getElementById('portalSection');
    const logout = document.getElementById('logoutBtn');
    if (login) login.style.display = 'block';
    if (portal) portal.style.display = 'none';
    if (logout) logout.style.display = 'none';
    assignedSociety = assignedSocietyName = '';
    societyIsId = false;
    resetShiftCard();
}

function escapeText(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
}

// "societyId=aangan" when the server gave an id, otherwise the old name form.
function societyQuery(nameParameter) {
    return `${societyIsId ? 'societyId' : nameParameter}=${encodeURIComponent(assignedSociety)}`;
}

// --- Start your shift: opens on demand ----------------------------------------
// The society's guard list is needed only to pick who is on duty, so it is
// fetched the first time the shift card is opened (once per sign-in; a failed
// load is retried on the next open), not at every sign-in or page open.
let guardListPromise = null;

function shiftParts() {
    return {
        toggle: document.getElementById('shiftToggle'),
        body: document.getElementById('shiftBody'),
        select: document.getElementById('guardSelect'),
        activate: document.getElementById('activateBtn'),
        status: document.getElementById('guardListStatus')
    };
}

function isShiftOpen() {
    const { toggle } = shiftParts();
    return Boolean(toggle) && toggle.getAttribute('aria-expanded') === 'true';
}

function setGuardOptions(guards, placeholder) {
    const { select, activate } = shiftParts();
    if (!select) return;
    select.innerHTML = '';
    if (placeholder) {
        select.append(new Option(placeholder, ''));
    } else {
        guards.forEach(guard => {
            const option = new Option(guard.name, guard.name);
            option.dataset.phone = guard.phone || '';
            select.append(option);
        });
    }
    const ready = !placeholder && guards.length > 0;
    select.disabled = !ready;
    if (activate) activate.disabled = !ready;
}

async function fetchGuardList() {
    const { status } = shiftParts();
    const society = assignedSociety;
    setGuardOptions([], 'Loading guards…');
    if (status) status.textContent = '';
    try {
        const res = await authenticatedFetch(`${API_BASE}/guards?${societyQuery('society')}`);
        if (!res.ok) throw new Error(`Guard list failed (${res.status})`);
        const guards = await res.json();
        if (!Array.isArray(guards)) throw new Error('Invalid guard list.');
        if (society !== assignedSociety) return false;
        const named = guards.filter(guard => guard && guard.name);
        if (named.length) setGuardOptions(named);
        else setGuardOptions([], 'No guards are registered for this society yet.');
        return true;
    } catch (e) {
        console.error('Guard list error:', e);
        if (society === assignedSociety) {
            setGuardOptions([], 'Could not load the guard list.');
            if (status) status.textContent = 'Could not load the guard list. Close and reopen this section to try again.';
        }
        return false;
    }
}

function loadGuardList() {
    if (!guardListPromise) {
        const attempt = fetchGuardList().then(loaded => {
            if (!loaded && guardListPromise === attempt) guardListPromise = null;
            return loaded;
        });
        guardListPromise = attempt;
    }
    return guardListPromise;
}

function setShiftOpen(open) {
    const { toggle, body } = shiftParts();
    if (!toggle || !body) return Promise.resolve(false);
    toggle.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
    return open && assignedSociety ? loadGuardList() : Promise.resolve(true);
}

// A new sign-in (or sign-out): close the card and forget the old list.
function resetShiftCard() {
    guardListPromise = null;
    setShiftOpen(false);
    setGuardOptions([], 'Loading guards…');
    const { status } = shiftParts();
    if (status) status.textContent = '';
}

document.getElementById('shiftToggle')?.addEventListener('click', () => setShiftOpen(!isShiftOpen()));

window.OwGuardPortal = { setShiftOpen, isShiftOpen, loadGuardList };

async function initializeGuardPortal(email) {
    try {
        const currentUser = auth.currentUser;
        if (currentUser) {
            await currentUser.getIdToken(true);
        }

        // One request: the guard's own record says who they are and which
        // society they work for. Nothing else is fetched until it is needed.
        const res = await authenticatedFetch(`${API_BASE}/guards?email=${encodeURIComponent(email)}`);
        const guardsList = await res.json();
        
        if (!Array.isArray(guardsList) || guardsList.length === 0) {
            await signOut(auth);
            setSignedOutView();
            window.showModal(NOT_GUARD_MESSAGE);
            return;
        }
        
        const profile = guardsList[0];
        assignedSocietyName = profile.society || '';
        societyIsId = Boolean(profile.societyId);
        assignedSociety = profile.societyId || profile.society;
        resetShiftCard();
        
        document.getElementById('login-section').style.display = 'none';
        document.getElementById('portalSection').style.display = 'block';
        document.getElementById('logoutBtn').style.display = 'block';
    } catch (e) { 
        console.error("Portal load error:", e);
        // A guard-only 403/404 (e.g. an admin account) must not leave the portal
        // open; fall back to the sign-in card.
        setSignedOutView();
        window.showModal("Error loading portal profile data.");
    }
}

onAuthStateChanged(auth, async (user) => {
    if (user) {
        await initializeGuardPortal(user.email);
    } else {
        setSignedOutView();
    }
});

document.getElementById('loginBtn')?.addEventListener('click', async () => {
    const emailInput = document.getElementById('email');
    const passInput = document.getElementById('pass');
    if (!emailInput || !passInput) return;

    const email = emailInput.value.trim().toLowerCase();
    const pass = passInput.value.trim();

    // Check for empty fields
    if (!email || !pass) {
        window.showModal("Pls enter email id and password");
        return;
    }
    
    if (!isPlausibleEmail(email)) {
        window.showModal("Please enter a valid email id.");
        return;
    }

    // Is this address actually a guard? Checked before the password is sent, so
    // an ordinary (or admin) account is turned away with a clear message instead
    // of briefly signing in.
    const loginBtn = document.getElementById('loginBtn');
    if (loginBtn) loginBtn.disabled = true;
    try {
        const role = await lookupStaffRole(email);
        if (role === 'admin' || role === 'master') {
            window.showModal(ADMIN_NOT_GUARD_MESSAGE);
            return;
        }
        if (role !== 'guard') {
            window.showModal(NOT_GUARD_MESSAGE);
            return;
        }
    } catch (e) {
        window.showModal("Could not check whether this email is a guard. Check your connection and try again.");
        return;
    } finally {
        if (loginBtn) loginBtn.disabled = false;
    }

    try {
        console.log("Attempting guard login for:", email);
        await signInWithEmailAndPassword(auth, email, pass);
        window.showModal("Login successful!");
    } catch (e) {
        console.error("Firebase Guard Login Error:", e);

        if (e.code === 'auth/invalid-credential' || e.code === 'auth/user-not-found' || e.code === 'auth/wrong-password') {
            window.showModal("Wrong email or password entered");
        } else if (e.message?.includes("App Check token is invalid")) {
            window.showModal("Access Denied: App Check verification failed.");
        } else {
            window.showModal("Login failed: " + (e.code || "Error"));
        }
    }
});

// Forgot password: a 6-digit code is emailed to a registered guard address
// (valid for 2 minutes), and a matching code lets them choose a new password.
// The dialog lives in password-reset.js, shared with the admin page; an
// unregistered address gets "No such email id exists.".
document.getElementById('forgotPasswordBtn')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const emailInput = document.getElementById('email');
    const email = emailInput ? emailInput.value.trim().toLowerCase() : "";
    if (!email) return window.showModal("Pls enter email id");
    if (!isPlausibleEmail(email)) return window.showModal("Please enter a valid email id.");
    if (!window.OwPasswordReset) return window.showModal("Password reset could not load. Refresh the page and try again.");

    button.disabled = true;
    try {
        await window.OwPasswordReset.start({
            email, portal: 'guard', apiBase: API_BASE, fetch: authenticatedFetch,
            showModal: window.showModal, returnFocus: button
        });
    } finally {
        button.disabled = false;
    }
});

document.getElementById('activateBtn')?.addEventListener('click', async () => {
    const select = document.getElementById('guardSelect');
    if (!select || !assignedSociety) return;
    
    if (!select.value) return window.showModal("Choose the guard on duty first.");

    try {
        const selectedOption = select.options[select.selectedIndex];
        
        const res = await authenticatedFetch(`${API_BASE}/societies/${encodeURIComponent(assignedSociety)}/active-guard`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ 
                activeGuardName: select.value, 
                activeGuardPhone: selectedOption ? selectedOption.dataset.phone : "" 
            })
        });
        if (!res.ok) throw new Error(`Activation failed (${res.status})`);
        
        window.showModal("Duty activated successfully for " + (assignedSocietyName || assignedSociety));
    } catch (e) {
        console.error("Activation error:", e);
        window.showModal("Failed to activate duty.");
    }
});

document.getElementById('searchBtn')?.addEventListener('click', async () => {
    const vNum = document.getElementById('vSearch').value.trim().toUpperCase();
    if (!vNum) return window.showModal("Enter a valid vehicle number.");

    try {
        // One targeted lookup by plate; the society id spares the server a
        // search through every society.
        const res = await authenticatedFetch(`${API_BASE}/vehicles?${societyQuery('societyName')}&vehicleNumber=${encodeURIComponent(vNum)}`);
        if (!res.ok) throw new Error(`Search failed (${res.status})`);
        const vehicles = await res.json();
        const resultDiv = document.getElementById('result');
        
        if (Array.isArray(vehicles) && vehicles.length > 0) {
            const d = vehicles[0];
            // Resident-entered text: shown as text, never as markup.
            const phone = String(d.mobileNumber || '').replace(/[^\d+]/g, '');
            resultDiv.innerHTML = `<div style="font-family: sans-serif;">Flat/Name: <b>${escapeText(d.flatNumber)}</b><br><a href="tel:${escapeText(phone)}">📞 Call: ${escapeText(d.mobileNumber)}</a></div>`;
        } else {
            window.showModal("No vehicle found for this society.");
            resultDiv.innerHTML = "";
        }
    } catch (e) {
        window.showModal("Search error.");
    }
});

document.getElementById('logoutBtn')?.addEventListener('click', async () => { 
    await signOut(auth);
    location.reload(); 
});

