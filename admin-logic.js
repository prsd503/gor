import { auth, authenticatedFetch } from "./app.js";
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { Filesystem, Directory, Encoding } from 'https://cdn.jsdelivr.net/npm/@capacitor/filesystem@latest/+esm';
import { Share } from 'https://cdn.jsdelivr.net/npm/@capacitor/share@latest/+esm';

const API_BASE_URL = (window.OWL_API_BASE || 'https://us-central1-finder-owl.cloudfunctions.net/api');
const NG_HEADERS = { 'ngrok-skip-browser-warning': 'true' };

let assignedSociety = "";
let assignedSocietyId = "";
let isMasterAdminUser = false;

// --- UI & Global Helpers ---
// The app never uses window.alert/confirm: every message and confirmation is
// an in-page dialog so it keeps working inside the native WebView.
window.showModal = (msg, showConfirm = false, confirmLabel) => {
    // textContent (not innerText) so the message is real text everywhere,
    // including when the dialog is measured by non-browser renderers.
    document.getElementById('modalMessage').textContent = msg;
    const confirmBtn = document.getElementById('confirmDeleteBtn');
    if (confirmBtn) {
        confirmBtn.style.display = showConfirm ? 'inline-block' : 'none';
        confirmBtn.textContent = confirmLabel || "Confirm delete";
    }
    document.getElementById('customModal').style.display = 'block';
};
window.closeModal = () => {
    document.getElementById('customModal').style.display = 'none';
    window.runConfirmAction = null;
};
// Replacement for window.confirm: the action only runs after the user presses
// the dialog's confirm button; closing the dialog cancels it.
window.confirmAction = (message, action, confirmLabel) => {
    window.runConfirmAction = () => { window.closeModal(); action(); };
    window.showModal(message, true, confirmLabel);
};

window.downloadCSV = async function(content, filename) {
    try {
        const isNative = window.location.href.includes("capacitor://") || window.Capacitor?.isNativePlatform();

        if (isNative) {
            const tempFile = await Filesystem.writeFile({
                path: filename,
                data: content,
                directory: Directory.Cache,
                encoding: Encoding.UTF8
            });

            await Share.share({
                title: filename,
                url: tempFile.uri,
                dialogTitle: `Download ${filename}`
            });
        } else {
            const base64Data = btoa(unescape(encodeURIComponent(content)));
            const dataUri = `data:text/csv;charset=utf-8;base64,${base64Data}`;

            const link = document.createElement("a");
            link.href = dataUri;
            link.setAttribute('download', filename);
            link.style.display = 'none';

            document.body.appendChild(link);
            link.click();

            setTimeout(() => {
                document.body.removeChild(link);
            }, 100);
        }
    } catch (err) {
        console.error("Download Error:", err);
        window.showModal("Download Error: " + (err.message || err));
    }
};

// The Owl Watcher team's WhatsApp number lives in Firestore
// (configs/owlwatcher.teamPhone). team-contact.js loads it for the menu's
// Contact link, once per page at most; the master's phone box and the
// ad-approval message use the same number rather than asking again.
const FALLBACK_TEAM_PHONE = "919033406816";
const teamContact = () => window.OwTeamContact || null;

function teamPhoneNow() {
    return teamContact() ? teamContact().phone() : FALLBACK_TEAM_PHONE;
}

// Fills the master's phone box with the stored number, and with the API's
// answer if that arrives later and the box has not been edited meanwhile.
function showTeamPhone(input) {
    if (!input) return;
    const shown = teamPhoneNow();
    input.value = shown;
    teamContact()?.ready.then(phone => {
        if (input.value === shown) input.value = phone;
    });
}

// --- Cards open on demand ---------------------------------------------------
// Every card on this page starts closed, and a card's data is fetched only when
// the admin opens it. Signing in therefore costs nothing beyond the membership
// check, and a card nobody opens costs no Firestore reads at all. A card loads
// once per society: closing and reopening it reuses what is already on screen.
const pageSections = new Map();   // card name -> { load, reset }
const sectionLoads = new Map();   // card name -> { society, promise }, loaded or loading

function registerSection(name, handlers) {
    pageSections.set(name, handlers);
}

function sectionParts(name) {
    const card = document.querySelector(`[data-section="${name}"]`);
    const toggle = card ? card.querySelector('.section-toggle') : null;
    const body = toggle ? document.getElementById(toggle.getAttribute('aria-controls')) : null;
    return { toggle, body };
}

function isSectionOpen(name) {
    const { toggle } = sectionParts(name);
    return Boolean(toggle) && toggle.getAttribute('aria-expanded') === 'true';
}

// Resolves to true once the card holds the current society's data. A card with
// nothing to load is always ready; a failed load is forgotten so that opening
// the card again retries it.
function loadSection(name) {
    const section = pageSections.get(name);
    if (!section || !section.load) return Promise.resolve(true);
    const society = assignedSociety;
    if (!society) return Promise.resolve(false);
    const current = sectionLoads.get(name);
    if (current && current.society === society) return current.promise;
    const entry = { society };
    entry.promise = (async () => {
        let loaded = false;
        try {
            loaded = (await section.load()) !== false;
        } catch (err) {
            console.error(`Could not load the ${name} card:`, err);
        }
        if (!loaded && sectionLoads.get(name) === entry) sectionLoads.delete(name);
        return loaded;
    })();
    sectionLoads.set(name, entry);
    return entry.promise;
}

function setSectionOpen(name, open) {
    const { toggle, body } = sectionParts(name);
    if (!toggle || !body) return Promise.resolve(false);
    toggle.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
    return open ? loadSection(name) : Promise.resolve(true);
}

function openSection(name) {
    return setSectionOpen(name, true);
}

function closeAllSections() {
    document.querySelectorAll('[data-section]').forEach(card => setSectionOpen(card.dataset.section, false));
}

// The active society changed (a sign-in, or the master switched society), so
// whatever the cards hold belongs to the previous one. Open cards reload now;
// closed cards are cleared and load when they are next opened.
function societyChanged() {
    sectionLoads.clear();
    pageSections.forEach((section, name) => {
        if (section.reset) section.reset();
        if (isSectionOpen(name)) loadSection(name);
    });
}

document.querySelectorAll('[data-section] .section-toggle').forEach(toggle => {
    toggle.addEventListener('click', () => {
        const name = toggle.closest('[data-section]').dataset.section;
        setSectionOpen(name, !isSectionOpen(name));
    });
});

window.OwAdminSections = { openSection, isSectionOpen, loadSection, societyChanged, closeAllSections };

window.addEventListener("DOMContentLoaded", async () => {
    document.getElementById("logoutBtn")?.addEventListener("click", () => {
        localStorage.removeItem("adminLoggedIn");
        localStorage.removeItem("isAdminMaster");
        // Never let a later visitor of the deletion pages inherit this society.
        window.OwRequestContext?.clear();
        document.getElementById("login-section").style.display = "block";
        document.getElementById("search-section").style.display = "none";
        document.getElementById("data-section").style.display = "none";
        const masterPanel = document.getElementById("master-admin-panel");
        if (masterPanel) masterPanel.style.display = "none";
        const spinSection = document.getElementById("masterAdminSpinSection");
        if (spinSection) spinSection.style.display = "none";
        const maintenanceSection = document.getElementById("masterMaintenanceSection");
        if (maintenanceSection) maintenanceSection.style.display = "none";
        window.OwRequestContext?.clear();
        closeAllSections();
    });

    // --- Master maintenance jobs -------------------------------------------
    // On-demand replacements for the old scheduled Cloud Run job. Only the
    // master portal can see the buttons; the server re-checks requireMaster.
    const maintenanceStatus = document.getElementById("maintenanceStatus");
    async function runMaintenanceJob(job, button) {
        button.disabled = true;
        if (maintenanceStatus) maintenanceStatus.textContent = "Running " + job + "…";
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/maintenance/${job}`, { method: "POST" });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            if (maintenanceStatus) maintenanceStatus.textContent = job === "notices"
                ? `Done — shifted ${data.shifted} notice(s) across all societies.`
                : job === "prune-spin-history"
                    ? `Done — deleted ${data.attempts || 0} old spin attempt(s) and ${data.spinStats || 0} old daily bucket(s).`
                    : `Done — deleted ${data.deleted} expired booking(s) (older than 7 days) across all societies.`;
        } catch (err) {
            console.error("Maintenance job failed:", err);
            if (maintenanceStatus) maintenanceStatus.textContent = `Could not run the job: ${err.message}`;
        } finally {
            button.disabled = false;
        }
    }
    document.getElementById("btnShiftNotices")?.addEventListener("click", e => runMaintenanceJob("notices", e.currentTarget));
    document.getElementById("btnCleanupBookings")?.addEventListener("click", e => runMaintenanceJob("bookings", e.currentTarget));
    document.getElementById("btnPruneSpinHistory")?.addEventListener("click", e => runMaintenanceJob("prune-spin-history", e.currentTarget));

    // One-off speed-up: tag a society's legacy records with their society id so
    // every scoped read costs one query instead of three. Safe to press again.
    document.getElementById("btnMigrateLegacy")?.addEventListener("click", async (e) => {
        const button = e.currentTarget;
        const societyName = (document.getElementById("adminSocietyQuery")?.value || "").trim();
        if (!societyName) {
            // The field lives in the Society spin counts card, which may be
            // closed; opening it reads nothing.
            openSection("spins");
            document.getElementById("adminSocietyQuery")?.focus();
            if (maintenanceStatus) maintenanceStatus.textContent = "Type the society name in Society spin counts → Society name first, then press the button again.";
            return;
        }
        button.disabled = true;
        if (maintenanceStatus) maintenanceStatus.textContent = `Tagging ${societyName}'s legacy records…`;
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/maintenance/migrate-society`, {
                method: "POST",
                body: JSON.stringify({ societyName })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            const totals = data.updated || {};
            const count = Object.values(totals).reduce((sum, value) => sum + (Number(value) || 0), 0);
            if (maintenanceStatus) maintenanceStatus.textContent = count
                ? `Done — tagged ${count} legacy record(s) in ${data.society}. Reads for this society now use a single query.`
                : `Nothing to do — ${data.society} had no untagged records.`;
        } catch (err) {
            console.error("Legacy migration failed:", err);
            if (maintenanceStatus) maintenanceStatus.textContent = `Could not tag the records: ${err.message}`;
        } finally {
            button.disabled = false;
        }
    });
});


// --- Master login: society spin counts ------------------------------------
// The button used to be an inline onclick calling this (module-scoped, so never
// on window) function - plus a second, unauthenticated copy inside admin.html.
// Both are gone: the page binds #checkSpinsBtn and the request goes through
// authenticatedFetch, which is the only thing that can satisfy requireMaster.
async function loadSocietySpins(societyName) {
    const res = await authenticatedFetch(`${API_BASE_URL}/contest/spinstats?societyName=${encodeURIComponent(societyName)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const error = new Error(data.error || `Request failed (${res.status})`);
        error.status = res.status;
        throw error;
    }
    return data;
}

function spinStatTile(label, value) {
    return `<div class="spin-tile"><span class="spin-label">${label}</span><span class="spin-value">${escapeText(value)}</span></div>`;
}

function renderSpinStats(data, societyName) {
    const resultDiv = document.getElementById('spinStatsResult');
    if (!resultDiv) return;
    const lifetime = data.totalLifetimeSpins !== undefined ? data.totalLifetimeSpins : (data.totalSpins || 0);
    const lines = [
        `<div><b>Society:</b> ${escapeText(data.societyName || societyName)}</div>`,
        '<div class="spin-grid">',
        spinStatTile('Lifetime spins', lifetime),
        spinStatTile('Spins today (IST)', data.totalDaySpins || 0),
        spinStatTile('This month (IST)', data.totalMonthSpins || 0),
        spinStatTile('Days recorded (IST)', data.daysRecorded || 0),
        '</div>',
        `<div class="spin-winner">🏆 Latest winner flat: ${escapeText(data.winnerFlat || 'None yet')}</div>`
    ];
    if (!lifetime) {
        lines.push('<p class="spin-note">No spins are recorded for this society yet. Spins appear here after a resident spins in the contest.</p>');
    } else {
        if (data.lastIstSpinDate) lines.push(`<p class="spin-note">Last IST spin recorded: ${escapeText(data.lastIstSpinDate)}.</p>`);
        if (data.legacySpins) {
            lines.push(`<p class="spin-note">${escapeText(data.legacySpins)} historical spin(s) are included in lifetime totals only. Older UTC-day records cannot be accurately split into IST days${data.lastLegacySpinDate ? `; last historical date: ${escapeText(data.lastLegacySpinDate)}` : ''}.</p>`);
        }
    }
    resultDiv.innerHTML = lines.join('');
}

async function fetchSocietySpins() {
    const societyName = document.getElementById('adminSocietyQuery').value.trim();
    const resultDiv = document.getElementById('spinStatsResult');
    if (!resultDiv) return;

    if (!societyName) {
        resultDiv.innerText = "Please enter a society name.";
        return;
    }

    resultDiv.innerHTML = "Fetching stats...";
    try {
        renderSpinStats(await loadSocietySpins(societyName), societyName);
    } catch (err) {
        // Say what actually happened instead of the old catch-all message.
        if (err.status === 401) {
            resultDiv.innerHTML = '<span class="spin-error">Your session expired. Sign in again and retry.</span>';
        } else if (err.status === 403) {
            resultDiv.innerHTML = '<span class="spin-error">Only the master administrator can read society spin counts.</span>';
        } else if (err.status === 404) {
            resultDiv.innerHTML = `<span class="spin-error">No society named "${escapeText(societyName)}" was found. Check the spelling.</span>`;
        } else if (err.status === 503) {
            resultDiv.innerHTML = '<span class="spin-error">The server could not read spin data. Try again in a moment.</span>';
        } else {
            resultDiv.innerHTML = `<span class="spin-error">Could not load spin counts: ${escapeText(err.message || err)}</span>`;
        }
        console.error("Spin Stats Error:", err);
    }
}

// Stamp societyId onto older spin documents so per-society queries line up.
async function repairSpinData() {
    const societyName = document.getElementById('adminSocietyQuery').value.trim() ||
        (document.getElementById('masterSocietyInput') || {}).value || '';
    const resultDiv = document.getElementById('spinStatsResult');
    if (!societyName) return window.showModal("Enter the society name first, then repair its spin data.");
    window.confirmAction(`Rewrite the societyId on ${societyName}'s spin documents? This only adds the missing field.`, async () => {
        if (resultDiv) resultDiv.innerHTML = "Repairing spin data...";
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/contest/spinstats/backfill`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ societyName })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Repair failed (${res.status})`);
            window.showModal(data.updated
                ? `${data.society}: repaired ${data.updated} spin document(s). Reload the counts now.`
                : `${data.society}: every spin document already had its societyId.`);
            await fetchSocietySpins();
        } catch (err) {
            if (resultDiv) resultDiv.innerHTML = "";
            window.showModal("Repair failed: " + (err.message || err));
        }
    }, "Rewrite");
}

window.fetchSocietySpins = fetchSocietySpins;
window.repairSpinData = repairSpinData;
window.OwAdminSpins = { loadSocietySpins, renderSpinStats, fetchSocietySpins, repairSpinData };


// --- Security Guard Management Logic ---
document.getElementById('searchGuardBtn')?.addEventListener('click', async () => {
    const searchName = document.getElementById('searchGuardName').value.trim().toLowerCase();
    if (!searchName) return window.showModal("Please enter a guard name to search.");

    try {
        const res = await authenticatedFetch(`${API_BASE_URL}/guards?society=${encodeURIComponent(assignedSociety)}&name_lower=${encodeURIComponent(searchName)}`);
        const guards = await res.json();

        if (guards.length === 0) {
            window.showModal("No guard found with that name.");
            return;
        }

        const data = guards[0];
        document.getElementById('gEmail').value = data.email || data.id;
        document.getElementById('gName').value = data.name || "";
        document.getElementById('gPhone').value = data.phone || "";
        window.showModal("Guard details loaded into form.");
    } catch (err) {
        window.showModal("Error searching for guard.");
        console.error(err);
    }
});

document.getElementById('addGuardBtn')?.addEventListener('click', async () => {
    const email = document.getElementById('gEmail').value.trim().toLowerCase();
    const name = document.getElementById('gName').value.trim();
    const phone = document.getElementById('gPhone').value.trim();

    if (!email || !name) return window.showModal("Guard Email and Name are required.");

    try {
        const nameLower = name.toLowerCase();
        const res = await authenticatedFetch(`${API_BASE_URL}/guards?society=${encodeURIComponent(assignedSociety)}&name_lower=${encodeURIComponent(nameLower)}`);
        const guards = await res.json();

        let targetDocId = email; 
        if (guards.length > 0) {
            targetDocId = guards[0].id;
        }

        const saveRes = await authenticatedFetch(`${API_BASE_URL}/guards`, {
            method: 'POST',
            body: JSON.stringify({ targetDocId, email, name, name_lower: nameLower, phone, society: assignedSociety })
        });
        if (!saveRes.ok) {
            // e.g. "This email belongs to a society admin…": say why, never "saved".
            const body = await saveRes.json().catch(() => ({}));
            return window.showModal(body && body.error ? String(body.error) : "Failed to save guard details.");
        }

        window.showModal("Guard saved successfully!");
    } catch (err) {
        window.showModal("Failed to save guard details.");
    }
});

document.getElementById('deleteGuardBtn')?.addEventListener('click', async () => {
    const email = document.getElementById('gEmail').value.trim().toLowerCase();
    if (!email) return window.showModal("Please specify or search the guard email to delete.");

    try {
        await authenticatedFetch(`${API_BASE_URL}/guards/${email}`, { method: 'DELETE' });
        window.showModal("Guard deleted successfully.");
        document.getElementById('gEmail').value = "";
        document.getElementById('gName').value = "";
        document.getElementById('gPhone').value = "";
    } catch (err) {
        window.showModal("Failed to delete guard record.");
    }
});

// --- Vehicle Registration Logic ---
const vehicleForm = document.getElementById("vehicleForm");
if (vehicleForm) {
    vehicleForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const submitBtn = e.target.querySelector("button[type='submit']");
        const originalBtnText = submitBtn.innerHTML;
        
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<div class="loading-spinner"></div> Registering...';

        const flatNumber = document.getElementById("flatSelect").value;
        const vehicleNumber = document.getElementById("vehicleNumber").value.trim().toUpperCase();
        const residentType = document.getElementById("residentTypeSelect")?.value || "Owner";
        const mobileNumber = document.getElementById("mobileNumber").value.trim();
        const vehicleType = document.getElementById("vehicleType").value;
        const targetSociety = societyData.name || societyId;
        
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/vehicles?societyName=${encodeURIComponent(targetSociety)}&vehicleNumber=${encodeURIComponent(vehicleNumber)}`);
            const existing = await res.json();

            if (existing.length > 0) {
                showModal("<p>❌ <b>Duplicate Entry</b><br>This vehicle number is already registered for this society.</p>");
                return;
            }

            // Only this flat's records are needed for the allowance check. Asking
            // for the whole society downloaded and read every vehicle on each save.
            const flatRes = await authenticatedFetch(`${API_BASE_URL}/vehicles?societyName=${encodeURIComponent(targetSociety)}&flatNumber=${encodeURIComponent(flatNumber)}`);
            const flatVehicles = await flatRes.json();

            let current4WheelerCount = 0;
            let current2WheelerCount = 0;

            flatVehicles.forEach(data => {
                if (data.vehicleType === "4-Wheeler") current4WheelerCount++;
                if (data.vehicleType === "2-Wheeler") current2WheelerCount++;
            });

            const max4Wheeler = societyData.max4Wheeler !== undefined ? societyData.max4Wheeler : 1;
            const max2Wheeler = societyData.max2Wheeler !== undefined ? societyData.max2Wheeler : 2;

            if (vehicleType === "4-Wheeler" && current4WheelerCount >= max4Wheeler) {
                showModal(`<p>⚠️ Limit Reached! Only <b>${max4Wheeler}</b> Four-Wheeler(s) are allowed per flat.</p>`);
                return;
            }

            if (vehicleType === "2-Wheeler" && current2WheelerCount >= max2Wheeler) {
                showModal(`<p>⚠️ Limit Reached! Only <b>${max2Wheeler}</b> Two-Wheeler(s) are allowed per flat.</p>`);
                return;
            }

            await authenticatedFetch(`${API_BASE_URL}/vehicles`, {
                method: 'POST',
                body: JSON.stringify({
                    vehicleNumber,
                    flatNumber,
                    residentType,
                    mobileNumber,
                    vehicleType,
                    societyName: targetSociety
                })
            });

            showModal("<p>✅ Vehicle registered successfully!</p>");
            setTimeout(() => window.location.href = "index.html", 1500);
        } catch (err) {
            console.error(err);
            showModal("<p>❌ Error saving entry. Try again.</p>");
        } finally {
            submitBtn.disabled = false;
            submitBtn.innerHTML = originalBtnText;
        }
    });
}

// --- Vehicle Search Logic ---
function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function digitsOnly(value) {
    return String(value == null ? '' : value).replace(/\D/g, '');
}

// Loads a registry record into the add/edit form so the admin can change it.
window.editVehicle = (docId) => {
    const record = registryCache.get(docId);
    if (!record) return window.showModal("That record is no longer loaded. Search again.");
    // The form's card may still be closed, with its flat list not loaded yet.
    const flatsReady = openSection('vehicleForm');
    document.getElementById('vNum').value = record.vehicleNumber || '';
    const flatField = document.getElementById('fNum');
    const storedFlat = record.flatNumber || '';
    flatField.value = storedFlat;
    keepFlatSelectable(storedFlat);
    // A flat list that arrives after this replaces the options; keep the
    // stored flat in it.
    flatsReady.then(() => {
        if (flatField.value === storedFlat) keepFlatSelectable(storedFlat);
    });
    document.getElementById('rType').value = record.residentType || '';
    document.getElementById('vType').value = record.vehicleType || '2-Wheeler';
    document.getElementById('mNum').value = digitsOnly(record.mobileNumber).slice(-10);
    const form = document.getElementById('vNum');
    if (form && typeof form.scrollIntoView === 'function') form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    document.getElementById('fNum')?.focus();
    window.showModal(`Editing ${record.vehicleNumber}. Change the details and press "Save changes".`);
};

window.deleteVehicleDoc = async (docId) => {
    const record = registryCache.get(docId);
    const label = record ? record.vehicleNumber : 'this vehicle';
    window.confirmAction(`Delete ${label} from the society registry? This cannot be undone.`, async () => {
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/vehicles/${encodeURIComponent(docId)}`, { method: 'DELETE' });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || `Delete failed (${res.status})`);
            }
            registryCache.delete(docId);
            renderVehicleResults([...registryCache.values()], `Updated: ${label} was deleted.`);
        } catch (err) {
            window.showModal("Failed to delete vehicle record: " + (err.message || err));
        }
    });
};

// `registryCache` keeps the last search results so Edit can fill the form.
const registryCache = new Map();

function renderVehicleResults(vehicles, emptyMessage) {
    const resultsDiv = document.getElementById('admin-results');
    if (!resultsDiv) return;
    if (!vehicles.length) {
        resultsDiv.innerHTML = `<p>${escapeHtml(emptyMessage || 'No vehicle found in this society.')}</p>`;
        return;
    }
    resultsDiv.innerHTML = vehicles.map((data) => {
        const mobile = digitsOnly(data.mobileNumber);
        const call = mobile
            ? `<a href="tel:${escapeHtml(mobile)}" style="color:#0066cc;text-decoration:none;">${escapeHtml(mobile)}</a>`
            : 'N/A';
        const deviceNote = data.deviceId
            ? '<div style="color:#8a6d3b;">Device-linked: the flat cannot be changed here.</div>'
            : '';
        return `
            <div class="vehicle-result" data-vehicle-id="${escapeHtml(data.id)}" style="background:#f4ece0; padding:10px; margin-top:8px; border-radius:8px; font-family: sans-serif; font-size: 0.95rem;">
                <b>Vehicle:</b> ${escapeHtml(data.vehicleNumber)}<br>
                <b>Vehicle Type:</b> ${escapeHtml(data.vehicleType || 'N/A')}<br>
                <b>Flat/Name:</b> ${escapeHtml(data.flatNumber || 'N/A')}<br>
                <b>Resident Type:</b> ${escapeHtml(data.residentType || 'N/A')}<br>
                <b>Mobile:</b> ${call}
                ${deviceNote}
                <div style="margin-top:8px; display:flex; gap:8px;">
                    <button type="button" data-action="edit" data-id="${escapeHtml(data.id)}" style="background:#6d4c33; color:#fff; border:none; border-radius:4px; font-size:0.9rem; padding:5px 12px; cursor:pointer;">Edit</button>
                    <button type="button" data-action="delete" data-id="${escapeHtml(data.id)}" style="background:#d32f2f; color:white; border: none; border-radius: 4px; font-size:0.9rem; padding:5px 10px; cursor: pointer;">Delete</button>
                </div>
            </div>
        `;
    }).join('');

    resultsDiv.querySelectorAll('button[data-action]').forEach(button => {
        button.addEventListener('click', () => {
            const id = button.dataset.id;
            if (button.dataset.action === 'edit') window.editVehicle(id);
            else window.deleteVehicleDoc(id);
        });
    });
}

document.getElementById('adminSearchBtn')?.addEventListener('click', async () => {
    const searchVal = document.getElementById('adminSearch').value.trim().toUpperCase();
    const resultsDiv = document.getElementById('admin-results');
    if (!searchVal) return window.showModal("Please enter a vehicle number to search.");
    if (!assignedSociety) return window.showModal("Your admin account is not assigned to a society yet.");
    resultsDiv.innerHTML = "Searching...";
    registryCache.clear();
    try {
        const res = await authenticatedFetch(`${API_BASE_URL}/vehicles?societyName=${encodeURIComponent(assignedSociety)}&vehicleNumber=${encodeURIComponent(searchVal)}`);
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || `Search failed (${res.status})`);
        }
        const vehicles = await res.json();
        (Array.isArray(vehicles) ? vehicles : []).forEach(vehicle => registryCache.set(vehicle.id, vehicle));
        renderVehicleResults([...registryCache.values()], `No vehicle ${searchVal} is registered in ${assignedSociety}.`);
    } catch (err) {
        resultsDiv.innerHTML = "";
        window.showModal("Error searching vehicle data: " + (err.message || err));
    }
});

document.getElementById('adminSearch')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        event.preventDefault();
        document.getElementById('adminSearchBtn')?.click();
    }
});

// Add / edit vehicle. The plate decides: if that number already exists in the
// assigned society the existing Firestore document is updated, otherwise a new
// one is created. The record id is never taken from the form, so an admin can
// never overwrite a vehicle in another society by pasting an id.
document.getElementById('saveBtn')?.addEventListener('click', async () => {
    const vNum = document.getElementById('vNum').value.trim().toUpperCase().replace(/\s+/g, ' ');
    let fNum = document.getElementById('fNum').value.trim();
    const rType = document.getElementById('rType').value;
    const mNum = digitsOnly(document.getElementById('mNum').value).slice(-10);
    const vType = document.getElementById('vType').value;

    if (!assignedSociety) return window.showModal("Your admin account is not assigned to a society yet.");
    if (!vNum || !fNum) return window.showModal("Vehicle number and Flat number/Name are required.");
    if (!/^[A-Z0-9 -]{1,20}$/.test(vNum)) return window.showModal("Vehicle number may contain only letters, digits, spaces and hyphens.");
    if (mNum && mNum.length !== 10) return window.showModal("Mobile number must be 10 digits (or left blank).");
    // The flat must be one the society has registered; the dropdown lists them,
    // and this catches a typed value that does not match any of them. The stored
    // casing wins, so "b2-201" is saved as the society's "B2-201".
    if (societyFlats.length) {
        const normalise = value => String(value || '').trim().toUpperCase().replace(/\s+/g, '');
        const match = societyFlats.find(flat => normalise(flat) === normalise(fNum));
        if (!match) {
            return window.showModal(`${escapeHtml(fNum)} is not a registered flat in ${escapeHtml(assignedSociety)}. Pick a flat from the list.`);
        }
        fNum = match;
        document.getElementById('fNum').value = match;
    }

    const saveBtn = document.getElementById('saveBtn');
    if (saveBtn) saveBtn.disabled = true;
    try {
        // Is this plate already in this society's registry?
        const lookup = await authenticatedFetch(`${API_BASE_URL}/vehicles?societyName=${encodeURIComponent(assignedSociety)}&vehicleNumber=${encodeURIComponent(vNum)}`);
        if (!lookup.ok) {
            const body = await lookup.json().catch(() => ({}));
            throw new Error(body.error || `Lookup failed (${lookup.status})`);
        }
        const found = await lookup.json();
        const existing = (Array.isArray(found) ? found : []).find(vehicle =>
            String(vehicle.vehicleNumber || '').trim().toUpperCase() === vNum) || null;

        const res = await authenticatedFetch(`${API_BASE_URL}/vehicles`, {
            method: 'POST',
            body: JSON.stringify({
                id: existing ? existing.id : null,
                vehicleNumber: vNum,
                flatNumber: fNum,
                residentType: rType || 'Resident',
                mobileNumber: mNum,
                vehicleType: vType,
                societyName: assignedSociety
            })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (body.code === 'vehicle-limit-reached') {
                // The API message already names the allowance and where to raise it.
                const limitError = new Error(body.error);
                limitError.isAllowance = true;
                throw limitError;
            }
            throw new Error(body.error || `Save failed (${res.status})`);
        }

        window.showModal(existing
            ? `${vNum} already existed in ${assignedSociety}, so its record was updated.`
            : `${vNum} was added to the ${assignedSociety} registry.`);

        // Keep the search results in step with the save.
        if (existing) {
            registryCache.set(existing.id, { ...existing, vehicleNumber: vNum, flatNumber: fNum, residentType: rType || 'Resident', mobileNumber: mNum, vehicleType: vType });
        } else {
            registryCache.clear();
        }

        document.getElementById('vNum').value = "";
        document.getElementById('fNum').value = "";
        document.getElementById('rType').value = "";
        document.getElementById('mNum').value = "";
        if (existing) renderVehicleResults([...registryCache.values()]);
        // Drop a stored flat that editing kept selectable. Saving a vehicle
        // does not change the flat list, so it is not downloaded again.
        if (registeredFlats) renderFlatOptions(registeredFlats);
    } catch (err) {
        const message = String(err.message || err);
        window.showModal(err.isAllowance ? message : "Failed to save vehicle: " + message);
        console.error(err);
    } finally {
        if (saveBtn) saveBtn.disabled = false;
    }
});

// The time pickers inherit theme.css, so they must use theme variables. A
// hardcoded white background with the page's light text (dark mode) made the
// selected time invisible against the card.
function buildTimeDropdownHTML(idPrefix) {
    let hourOptions = '<option value="">HH</option>';
    for (let i = 1; i <= 12; i++) {
        let hStr = i < 10 ? '0' + i : i;
        hourOptions += `<option value="${hStr}">${hStr}</option>`;
    }

    let minOptions = '<option value="00">00</option><option value="15">15</option><option value="30">30</option><option value="45">45</option>';

    return `
        <div class="time-picker">
            <select id="${idPrefix}Hour" aria-label="${idPrefix === 'end' ? 'End' : 'Start'} hour">${hourOptions}</select>
            <span class="time-sep" aria-hidden="true">:</span>
            <select id="${idPrefix}Min" aria-label="${idPrefix === 'end' ? 'End' : 'Start'} minutes">${minOptions}</select>
            <select id="${idPrefix}AmPm" aria-label="${idPrefix === 'end' ? 'End' : 'Start'} AM or PM">
                <option value="AM">AM</option>
                <option value="PM">PM</option>
            </select>
        </div>
    `;
}

function getSelectedTimeString(idPrefix) {
    const hh = document.getElementById(`${idPrefix}Hour`).value;
    const mm = document.getElementById(`${idPrefix}Min`).value;
    const ap = document.getElementById(`${idPrefix}AmPm`).value;

    if (!hh) return null;

    if (!/^[0-5]\d$/.test(mm || '')) return null;
    let hour24 = parseInt(hh, 10);
    if (!Number.isInteger(hour24) || hour24 < 1 || hour24 > 12) return null;
    if (ap === "PM" && hour24 < 12) hour24 += 12;
    if (ap === "AM" && hour24 === 12) hour24 = 0;

    const formattedHour24 = hour24 < 10 ? '0' + hour24 : hour24;
    return `${formattedHour24}:${mm}`;
}

document.getElementById('downloadTemplateBtn')?.addEventListener('click', () => {
    const csvContent = "VehicleNumber,FlatNumber/Name,ResidentType,MobileNumber,VehicleType\n" +
        "GJ01AB1234,A1-101,Owner,9876543210,2-Wheeler\n" +
        "GJ01CD5678,A1-101,Tenant,9812345678,4-Wheeler\n";
    window.downloadCSV(csvContent, "vehicle_template.csv");
});

// Bookings older than 7 days are removed automatically (server maintenance
// job). The list mirrors that rule so an expired booking never appears as
// "active" while waiting for the nightly clean-up.
const BOOKING_RETENTION_DAYS = 7;

function escapeText(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatBookingTime(iso) {
    const datePart = String(iso || '').split('T')[1];
    if (!datePart) return '';
    const [hour, minute] = datePart.split(':');
    const h = parseInt(hour, 10);
    if (Number.isNaN(h)) return '';
    const suffix = h >= 12 ? 'PM' : 'AM';
    return `${h % 12 || 12}:${minute} ${suffix}`;
}

function isExpiredBooking(booking, now = new Date()) {
    const end = new Date(booking && booking.end ? booking.end : booking && booking.start);
    if (Number.isNaN(end.getTime())) return false;
    const cutoff = new Date(now.getTime() - BOOKING_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    return end < cutoff;
}

// Sorted soonest first and grouped by date, so the admin reads the schedule
// the way it happens.
function renderActiveBookings(bookings, facilityNames) {
    const listContainer = document.getElementById('active-bookings-list');
    if (!listContainer) return;
    const upcoming = (Array.isArray(bookings) ? bookings : [])
        .filter(booking => !isExpiredBooking(booking))
        .sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')));
    if (!upcoming.length) {
        listContainer.innerHTML = "<h4>Active bookings</h4><p class='small' style='color: var(--ow-muted);'>No active bookings found.</p>";
        return;
    }
    listContainer.innerHTML = `<h4>Active bookings (${upcoming.length})</h4>` + upcoming.map(booking => {
        const facilityName = facilityNames[booking.facilityId] || booking.facilityId || 'Facility';
        const date = String(booking.start || '').split('T')[0];
        const startTime = formatBookingTime(booking.start);
        const endTime = formatBookingTime(booking.end);
        return `
            <div class="booking-item" data-booking-id="${escapeText(booking.id)}" style="background: var(--ow-surface-2); padding:10px; margin-top:8px; border-radius:8px; border: 1px solid var(--ow-border); font-size: 0.95rem;">
                <div>
                    <div class="booking-facility"><b>${escapeText(facilityName)}</b></div>
                    <div class="booking-when">${escapeText(date)}${startTime ? ` · ${escapeText(startTime)}${endTime ? ' to ' + escapeText(endTime) : ''}` : ''}</div>
                </div>
                <button type="button" data-booking-delete="${escapeText(booking.id)}" class="btn-danger-soft btn-sm" style="background: var(--ow-danger); color: #fff; font-size:0.8rem; padding:6px 12px;">Delete</button>
            </div>
        `;
    }).join('');

    listContainer.querySelectorAll('[data-booking-delete]').forEach(button => {
        button.addEventListener('click', () => window.deleteBooking(button.dataset.bookingDelete));
    });
}

// Resolves to true when the list was loaded. A caller that has just fetched the
// facility names (the Book a facility card) passes them in, which saves a
// second request for the same document.
async function loadActiveBookings(knownFacilityNames) {
    const society = assignedSociety;
    if (!society) return false;
    const listContainer = document.getElementById('active-bookings-list');
    if (!listContainer) return false;

    listContainer.innerHTML = "<p class='small' style='color: var(--ow-muted);'>Loading bookings...</p>";

    try {
        const [fRes, bRes] = await Promise.all([
            knownFacilityNames ? null : authenticatedFetch(`${API_BASE_URL}/facilities/${encodeURIComponent(society)}`),
            authenticatedFetch(`${API_BASE_URL}/bookings?society=${encodeURIComponent(society)}`)
        ]);
        if (!bRes.ok) throw new Error(`Bookings could not be loaded (${bRes.status})`);
        const facilityNames = knownFacilityNames || (fRes.ok ? await fRes.json() : {});
        const bookings = await bRes.json();
        // The master switched society meanwhile; the new society's load draws the list.
        if (society !== assignedSociety) return true;
        renderActiveBookings(bookings, facilityNames || {});
        return true;
    } catch (err) {
        if (society === assignedSociety) {
            listContainer.innerHTML = "<p class='small' style='color: var(--ow-danger);'>Could not load bookings. Please refresh.</p>";
        }
        console.error(err);
        return false;
    }
}

// --- Bulk vehicle import ---------------------------------------------------
// A small RFC-4180-ish CSV reader: quoted fields, escaped quotes, CRLF or LF
// line endings, and an optional header row in any column order. The browser
// parses the file; the API validates and writes it per society.
function parseCsvText(text, strict = false) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    let closedQuote = false;
    const source = String(text || '').replace(/^\uFEFF/, '');
    for (let i = 0; i < source.length; i++) {
        const char = source[i];
        if (quoted) {
            if (char === '"') {
                if (source[i + 1] === '"') { field += '"'; i++; }
                else { quoted = false; closedQuote = true; }
            } else field += char;
            continue;
        }
        if (char === '"') {
            if (strict && (field.trim() || closedQuote)) throw new Error('Invalid quote in CSV.');
            if (strict) field = '';
            quoted = true; continue;
        }
        if (char === ',') { row.push(field); field = ''; closedQuote = false; continue; }
        if (char === '\r') continue;
        if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; closedQuote = false; continue; }
        if (strict && closedQuote) {
            if (/\s/.test(char)) continue;
            throw new Error('Unexpected text after a quoted CSV field.');
        }
        field += char;
    }
    if (strict && quoted) throw new Error('Unclosed quote in CSV.');
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(cells => cells.some(cell => String(cell).trim() !== ''));
}

function formatFlatList(flats) {
    return flats.map(flat => {
        const value = String(flat);
        return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
    }).join('\n');
}

function validateFlatList(flats) {
    const cleaned = flats.map(value => String(value).trim()).filter(Boolean);
    if (cleaned.length > 1000) throw new Error('A society can have at most 1000 flat numbers or names.');
    if (cleaned.some(value => value.length > 80 || /[\r\n]/.test(value))) throw new Error('Each flat number or name must be at most 80 characters and on one line.');
    return [...new Set(cleaned)];
}

function parseFlatCsv(text) {
    const table = parseCsvText(text, true);
    if (table.some(row => row.length !== 1)) throw new Error('Use one FlatNumber/Name column. Enclose values containing commas in double quotes.');
    if (table.length && /^(flatnumber\/name|flatnumber|flat number|flat name|flatname|flat)$/i.test(table[0][0].trim())) table.shift();
    const flats = validateFlatList(table.map(row => row[0]));
    if (!flats.length) throw new Error('The CSV has no flat numbers or names.');
    return flats;
}

const IMPORT_COLUMNS = {
    vehicleNumber: ['vehiclenumber', 'vehicle no', 'vehicle_no', 'plate', 'platenumber', 'registrationnumber', 'vehicle'],
    flatNumber: ['flatnumber/name', 'flatnumber', 'flat no', 'flat_no', 'flat', 'flatname'],
    residentType: ['residenttype', 'resident', 'occupancy'],
    mobileNumber: ['mobilenumber', 'mobile', 'mobile no', 'phone', 'contact'],
    vehicleType: ['vehicletype', 'vehicle type', 'wheeler', 'category']
};

function columnKey(header) {
    const value = String(header == null ? '' : header).trim().toLowerCase().replace(/\s+/g, ' ');
    for (const [key, aliases] of Object.entries(IMPORT_COLUMNS)) {
        if (aliases.includes(value)) return key;
    }
    return null;
}

// Returns objects keyed by field name so the API never depends on column order.
function parseVehicleCsv(text) {
    const table = parseCsvText(text);
    if (!table.length) return [];
    const first = table[0].map(cell => String(cell).trim());
    const mapped = first.map(columnKey);
    const hasHeader = mapped.includes('vehicleNumber');
    const columns = hasHeader ? mapped : ['vehicleNumber', 'flatNumber', 'residentType', 'mobileNumber', 'vehicleType'];
    const dataRows = hasHeader ? table.slice(1) : table;
    return dataRows.map(cells => {
        const row = {};
        columns.forEach((key, index) => {
            if (!key) return;
            row[key] = cells[index] === undefined ? '' : String(cells[index]).trim();
        });
        return row;
    }).filter(row => Object.values(row).some(value => String(value).trim() !== ''));
}

function importHeadline(summary) {
    const party = `Added ${summary.added || 0}, updated ${summary.updated || 0}, duplicates skipped ${summary.repeat || 0}, rejected ${summary.rejected || 0}`;
    return `${summary.society ? summary.society + ': ' : ''}import complete. ${party} of ${summary.total || 0} row(s).`;
}

function renderImportReport(summary) {
    const report = document.getElementById('import-report');
    if (!report) return;
    const changes = Array.isArray(summary.changes) ? summary.changes : [];
    const errors = Array.isArray(summary.errors) ? summary.errors : [];
    const chip = (cls, text) => `<span class="import-chip ${cls}">${escapeText(text)}</span>`;
    const list = changes.slice(0, 200).map(change => {
        const verb = change.action === 'added' ? 'Added' : change.action === 'updated' ? 'Updated' : 'Skipped (duplicate)';
        return `<li><b>${escapeText(change.plate)}</b> — ${verb}${change.flat ? ` · flat ${escapeText(change.flat)}` : ''}${change.reason ? ` <span class="import-reason">(${escapeText(change.reason)})</span>` : ''}</li>`;
    }).join('');
    const errorList = errors.slice(0, 200).map(error =>
        `<li><b>${escapeText(error.plate || `line ${error.line}`)}</b> <span class="import-reason">— ${escapeText(error.reason)}</span></li>`).join('');
    report.innerHTML = `
        <div class="import-summary">
            ${chip('is-added', `Added ${summary.added || 0}`)}
            ${chip('is-updated', `Updated ${summary.updated || 0}`)}
            ${chip('is-repeat', `Duplicates skipped ${summary.repeat || 0}`)}
            ${chip('is-rejected', `Rejected ${summary.rejected || 0}`)}
            ${chip('', `Rows ${summary.total || 0}`)}
        </div>
        ${summary.truncated ? '<p class="small" style="color: var(--ow-danger);">Only the first 2000 rows were imported.</p>' : ''}
        ${changes.length ? `<h4>Per-vehicle result</h4><ul class="import-list">${list}</ul>` : ''}
        ${errors.length ? `<h4>Rejected rows</h4><ul class="import-list">${errorList}</ul>` : ''}
    `;
}

// FileReader rather than File.text(): the older WebView inside the native app
// has no File.text(), and the reader works everywhere.
function readFileText(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = event => resolve(String(event.target.result || ''));
        reader.onerror = () => reject(reader.error || new Error('The file could not be read.'));
        reader.readAsText(file);
    });
}

// The search results are rebuilt after an import so the admin sees new data.
function clearVehicleSearchCache() {
    registryCache.clear();
}

async function refreshVehicleSearchResults() {
    const input = document.getElementById('adminSearch');
    if (input && input.value.trim()) document.getElementById('adminSearchBtn')?.click();
}

// Plate list from an uploaded CSV: every cell of the first column (the plate
// column in both the template and an exported registry export), ignoring a
// header row and blanks.
function parseVehiclePlateCsv(text) {
    const table = parseCsvText(text);
    const plates = [];
    const seen = new Set();
    table.forEach(cells => {
        const value = String((cells && cells[0]) || '').trim().toUpperCase().replace(/\s+/g, ' ');
        if (!value || /^VEHICLENUMBER$|^VEHICLE$|^PLATE$|^VEHICLE NO$/.test(value)) return;
        if (seen.has(value)) return;
        seen.add(value);
        plates.push(value);
    });
    return plates;
}

function bulkDeleteHeadline(summary) {
    return `${summary.society ? summary.society + ': ' : ''}bulk delete complete. Deleted ${summary.deleted || 0} of ${summary.requested || 0} vehicle(s)`
        + `, not found ${summary.notFound || 0}`
        + (summary.skipped ? `, skipped ${summary.skipped}` : '')
        + (summary.failed ? `, failed ${summary.failed}` : '') + '.';
}

function renderBulkDeleteReport(summary) {
    const report = document.getElementById('bulk-delete-report');
    if (!report) return;
    const rows = Array.isArray(summary.plates) ? summary.plates : [];
    const chip = (cls, text) => `<span class="delete-chip ${cls}">${escapeText(text)}</span>`;
    const list = rows.map(row => `<li><b>${escapeText(row.plate)}</b> — ${escapeText(row.action === 'deleted' ? 'Deleted' : row.action === 'notFound' ? 'Not found' : 'Skipped')}${row.reason ? ` <span class="import-reason">(${escapeText(row.reason)})</span>` : ''}</li>`).join('');
    report.innerHTML = `
        <div class="import-summary">
            ${chip('is-deleted', `Deleted ${summary.deleted || 0}`)}
            ${chip('is-missing', `Not found ${summary.notFound || 0}`)}
            ${summary.skipped ? chip('', `Skipped ${summary.skipped}`) : ''}
            ${summary.failed ? chip('is-deleted', `Failed ${summary.failed}`) : ''}
            ${chip('', `Rows ${summary.requested || 0}`)}
        </div>
        ${summary.truncated ? '<p class="small" style="color: var(--ow-danger);">Only the first 2000 plates were processed.</p>' : ''}
        ${rows.length ? `<h4>Per-vehicle result</h4><ul class="import-list">${list}</ul>` : ''}
    `;
}

// Exposed for the page's own handlers and for tests.
window.OwAdminBookings = {
    renderActiveBookings, loadActiveBookings, isExpiredBooking,
    formatBookingTime, BOOKING_RETENTION_DAYS
};
window.OwAdminVehicles = {
    parseCsvText, parseVehicleCsv, renderImportReport, importHeadline,
    parseVehiclePlateCsv, renderBulkDeleteReport, bulkDeleteHeadline
};

// Bulk delete and Export all data are master-login tools. Everything marked
// data-master-only starts hidden (inline style) and is revealed only for the
// master account, so a society admin never sees them even for a moment.
function applyMasterOnlyVisibility(isMaster) {
    document.querySelectorAll('[data-master-only]').forEach(element => {
        element.style.display = isMaster ? '' : 'none';
    });
    const masterOnlySection = document.getElementById('bulk-section');
    if (masterOnlySection) masterOnlySection.style.display = isMaster ? 'block' : 'none';
}
window.OwAdminMasterTools = { applyMasterOnlyVisibility };

// --- Sign-in eligibility --------------------------------------------------
// Only addresses registered in Firestore `admins` may sign in here. The role is
// checked before Firebase auth (so no session is created for a stranger) and the
// token-backed membership check after sign-in remains the real gate.
const NOT_ADMIN_MESSAGE = "This email is not registered as a society admin. Ask the Owl Watcher team to add it, or sign in with an admin email.";
const GUARD_NOT_ADMIN_MESSAGE = "This email is registered as a guard, not a society admin. Please use the Guard portal to sign in.";

function isPlausibleEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Returns 'admin' | 'master' | 'guard' | null. 'null' also covers a failed
// lookup, and the two callers treat it as "not an admin".
async function lookupStaffRole(email) {
    const res = await authenticatedFetch(`${API_BASE_URL}/auth/staff-role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
    });
    if (!res.ok) throw new Error(`Staff check failed (${res.status})`);
    const data = await res.json().catch(() => ({}));
    return data && data.role ? String(data.role) : null;
}

window.OwAdminAuth = { lookupStaffRole, isPlausibleEmail, NOT_ADMIN_MESSAGE, GUARD_NOT_ADMIN_MESSAGE };

// Use the society list as a combobox when configured; otherwise accept text.
let societyFlats = [];
// The society's own list as last loaded (null until it is), so a stored flat
// that an edit kept selectable can be dropped again without a new request.
let registeredFlats = null;
const DEFAULT_FLAT_HINT = "Choose from this society's registered flat numbers.";

function renderFlatOptions(flats) {
    societyFlats = Array.isArray(flats) ? flats.filter(Boolean) : [];
    const list = document.getElementById('flatNumberOptions');
    if (!list) return;
    list.innerHTML = societyFlats.map(flat => `<option value="${escapeHtml(flat)}"></option>`).join('');
    const input = document.getElementById('fNum');
    if (input) {
        if (societyFlats.length) input.setAttribute('list', 'flatNumberOptions');
        else input.removeAttribute('list');
    }
    const hint = document.getElementById('fNumHint');
    if (hint) {
        hint.textContent = societyFlats.length
            ? `Choose from ${societyFlats.length} registered flat number(s) in this society.`
            : 'No flat list is configured. Enter a flat number or name.';
    }
}

// Keep a stored flat selectable so an edit never silently changes it.
function keepFlatSelectable(flat) {
    if (flat && !societyFlats.includes(flat)) renderFlatOptions([...societyFlats, flat]);
}

// The active society changed: forget the old list. The Add / edit vehicle card
// loads the new society's list when it is opened.
function resetFlatOptions() {
    societyFlats = [];
    registeredFlats = null;
    const list = document.getElementById('flatNumberOptions');
    if (list) list.innerHTML = '';
    document.getElementById('fNum')?.setAttribute('list', 'flatNumberOptions');
    const hint = document.getElementById('fNumHint');
    if (hint) hint.textContent = DEFAULT_FLAT_HINT;
}

// Resolves to true when the list was loaded.
async function loadSocietyFlats() {
    const society = assignedSociety;
    if (!society) return false;
    try {
        const res = await authenticatedFetch(`${API_BASE_URL}/societies/${encodeURIComponent(society)}/flats`);
        if (!res.ok) throw new Error(`Flat list failed (${res.status})`);
        const data = await res.json();
        if (society === assignedSociety) {
            registeredFlats = Array.isArray(data.flats) ? data.flats.filter(Boolean) : [];
            renderFlatOptions(registeredFlats);
        }
        return true;
    } catch (err) {
        console.error("Failed to load society flat numbers:", err);
        return false;
    }
}

window.OwAdminFlats = { loadSocietyFlats, renderFlatOptions, parseFlatCsv, formatFlatList, flats: () => [...societyFlats] };

document.addEventListener('DOMContentLoaded', () => {

    document.getElementById('checkSpinsBtn')?.addEventListener('click', () => fetchSocietySpins());
    document.getElementById('repairSpinsBtn')?.addEventListener('click', () => repairSpinData());
    document.getElementById('adminSocietyQuery')?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            fetchSocietySpins();
        }
    });

    let limitEditorGeneration = 0;
    let limitEditorSociety = '';
    async function loadSocietyLimits() {
        const society = assignedSociety;
        const generation = ++limitEditorGeneration;
        limitEditorSociety = '';
        const total = document.getElementById('maxTotalVehiclesInput');
        const save = document.getElementById('saveTotalVehiclesBtn');
        if (total) { total.value = ''; total.disabled = true; }
        if (save) save.disabled = true;
        if (!society) return false;
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/societies/${encodeURIComponent(society)}`);
            if (!res.ok) throw new Error('Could not load society limits.');
            const data = await res.json();
            if (generation !== limitEditorGeneration || society !== assignedSociety) return true;
            const max4 = document.getElementById('max4WheelerInput');
            const max2 = document.getElementById('max2WheelerInput');
            if (max4) max4.value = Number.isInteger(data.max4Wheeler) ? data.max4Wheeler : '';
            if (max2) max2.value = Number.isInteger(data.max2Wheeler) ? data.max2Wheeler : '';
            if (total) { total.value = Number.isInteger(data.maxTotalVehicles) ? data.maxTotalVehicles : ''; total.disabled = false; }
            const hint = document.getElementById('maxTotalVehiclesHint');
            if (hint) hint.textContent = 'Leave blank for no society-wide limit. Zero blocks new vehicles; existing vehicles can still be edited.';
            if (save) save.disabled = false;
            limitEditorSociety = society;
            return true;
        } catch (err) {
            if (generation !== limitEditorGeneration || society !== assignedSociety) return false;
            console.error("Failed to load society limits:", err);
            const hint = document.getElementById('maxTotalVehiclesHint');
            if (hint) hint.textContent = 'Could not load the society limit. Close and reopen this section to try again.';
            return false;
        }
    }
    window.OwAdminFlats.loadSocietyLimits = loadSocietyLimits;

    document.getElementById('saveTotalVehiclesBtn')?.addEventListener('click', async () => {
        const society = assignedSociety;
        if (!society || society !== limitEditorSociety) return window.showModal('Load the society limit before saving.');
        const raw = document.getElementById('maxTotalVehiclesInput').value.trim();
        if (raw && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > 1000000)) {
            return window.showModal('Enter a whole number from 0 to 1000000, or leave it blank for no limit.');
        }
        const maxTotalVehicles = raw === '' ? null : Number(raw);
        const button = document.getElementById('saveTotalVehiclesBtn');
        button.disabled = true;
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/societies/${encodeURIComponent(society)}/vehicle-cap`, {
                method: 'PATCH', body: JSON.stringify({ maxTotalVehicles })
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.error || 'Could not save the society limit.');
            window.showModal(`Society-wide vehicle limit updated for ${escapeHtml(society)}.`);
        } catch (err) {
            window.showModal(`Failed to save society vehicle limit: ${escapeHtml(err.message)}`);
        } finally {
            if (society === assignedSociety && limitEditorSociety === society) button.disabled = false;
        }
    });

    document.getElementById('saveSocietyLimitsBtn')?.addEventListener('click', async () => {
        const max4W = parseInt(document.getElementById('max4WheelerInput').value, 10);
        const max2W = parseInt(document.getElementById('max2WheelerInput').value, 10);

        if (isNaN(max4W) || isNaN(max2W)) {
            return window.showModal("Please enter valid numbers for vehicle limits.");
        }

        try {
            await authenticatedFetch(`${API_BASE_URL}/societies/${assignedSociety}/limits`, {
                method: 'PATCH',
                body: JSON.stringify({ max4Wheeler: max4W, max2Wheeler: max2W })
            });

            window.showModal("Society vehicle allowance limits updated successfully!");
        } catch (err) {
            console.error("Error saving limits:", err);
            window.showModal("Failed to save limits.");
        }
    });

    let flatEditorGeneration = 0;
    let flatEditorSociety = '';
    async function loadFlatNumbers() {
        const society = assignedSociety;
        const generation = ++flatEditorGeneration;
        flatEditorSociety = '';
        const textarea = document.getElementById('flatsInput');
        const file = document.getElementById('flatCsvFile');
        const save = document.getElementById('saveFlatsBtn');
        const status = document.getElementById('flatCsvStatus');
        if (!textarea || !file || !save) return false;
        textarea.value = '';
        textarea.disabled = file.disabled = save.disabled = true;
        if (!society) return false;
        if (status) status.textContent = 'Loading flat numbers for ' + society + '…';
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/societies/${encodeURIComponent(society)}`);
            if (!res.ok) throw new Error('Could not load the flat list.');
            const data = await res.json();
            if (!Array.isArray(data.flatList)) throw new Error('Invalid flat list response.');
            if (generation !== flatEditorGeneration || society !== assignedSociety) return true;
            textarea.value = formatFlatList(data.flatList);
            textarea.disabled = file.disabled = save.disabled = false;
            flatEditorSociety = society;
            if (status) status.textContent = 'CSV replaces the editor contents. Review and save to apply.';
            return true;
        } catch (err) {
            if (generation !== flatEditorGeneration || society !== assignedSociety) return false;
            console.error("Failed to load flat numbers:", err);
            if (status) status.textContent = 'Could not load flat numbers. Close and reopen this section to try again.';
            return false;
        }
    }
    window.OwAdminFlats.loadFlatNumbers = loadFlatNumbers;

    document.getElementById('flatCsvFile')?.addEventListener('change', async event => {
        const file = event.target.files && event.target.files[0];
        if (!file) return;
        const status = document.getElementById('flatCsvStatus');
        const generation = flatEditorGeneration;
        if (!flatEditorSociety || flatEditorSociety !== assignedSociety) return;
        try {
            if (file.size > 1024 * 1024) throw new Error('Choose a CSV file smaller than 1 MB.');
            const flats = parseFlatCsv(await readFileText(file));
            if (generation !== flatEditorGeneration) return;
            document.getElementById('flatsInput').value = formatFlatList(flats);
            status.textContent = `${flats.length} flat number(s) loaded into the editor. Review and select Save flat numbers to apply.`;
        } catch (err) {
            if (generation === flatEditorGeneration) status.textContent = `Could not load CSV: ${err.message}`;
        } finally {
            event.target.value = '';
        }
    });

    document.getElementById('saveFlatsBtn')?.addEventListener('click', async () => {
        if (!assignedSociety || flatEditorSociety !== assignedSociety) return window.showModal('Load the society flat list before saving.');
        const society = assignedSociety;
        try {
            const rawText = document.getElementById('flatsInput').value;
            const flatList = validateFlatList(parseCsvText(rawText, true).flat());
            const res = await authenticatedFetch(`${API_BASE_URL}/societies/${encodeURIComponent(society)}/flats`, {
                method: 'PATCH',
                body: JSON.stringify({ flatList })
            });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || 'Could not save flat numbers.');
            }
            if (society === assignedSociety && flatEditorSociety === society) {
                document.getElementById('flatsInput').value = formatFlatList(flatList);
                registeredFlats = flatList;
                renderFlatOptions(flatList);
            }
            window.showModal(`Flat numbers updated for ${escapeHtml(society)}.`);
        } catch (err) {
            console.error("Error saving flat numbers:", err);
            window.showModal(`Failed to save flat numbers: ${escapeHtml(err.message)}`);
        }
    });

    document.getElementById('masterSaveSocietyBtn')?.addEventListener('click', async () => {
        const newSociety = document.getElementById('masterSocietyInput').value.trim();
        if (!newSociety) return window.showModal("Please enter a valid society name.");
        
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/admins/verify-society?society=${encodeURIComponent(newSociety)}`);
            const data = await res.json();

            if (!data.exists) {
                return window.showModal(`Society "${newSociety}" does not exist in the system.`);
            }

            assignedSociety = newSociety;
            assignedSocietyId = data.id || "";
            // A master admin switched society: the deletion pages must name the
            // newly selected one, not the previous hand-off.
            window.OwRequestContext?.save({
                society: assignedSociety,
                societyId: assignedSocietyId,
                email: (auth.currentUser && auth.currentUser.email) || "",
                isMaster: isMasterAdminUser
            });
            window.showModal(`Active society switched to: ${assignedSociety}`);

            // Only the cards that are open reload now; the others load the new
            // society's data when they are opened.
            societyChanged();

            let resultsContainer = document.getElementById('master-society-data');
            if (!resultsContainer) {
                resultsContainer = document.createElement('div');
                resultsContainer.id = 'master-society-data';
                resultsContainer.style.cssText = "margin-top: 15px; text-align: left; font-size: 0.9rem; background: #fff; padding: 10px; border-radius: 6px; border: 1px solid #d32f2f;";
                (document.getElementById('masterControlsBody') || document.getElementById('master-admin-panel')).appendChild(resultsContainer);
            }

            resultsContainer.innerHTML = `<b>Linked Data for ${assignedSociety}:</b><br>Found admin profile(s) linked to this society.`;

        } catch (err) {
            console.error("Error verifying society existence:", err);
            window.showModal("Failed to verify society name.");
        }
    });

    // --- Notice board editor ----------------------------------------------
    // The boxes hold one day's notices (India time). At 12:00 am IST the notice
    // board moves on by itself: tomorrow's notice becomes today's and the
    // tomorrow box is emptied. The boxes follow the same rule, so a page left
    // open overnight never saves yesterday's notices as the new day's.
    const NOTICE_DAY_MS = 24 * 60 * 60 * 1000;
    const NOTICE_IST_OFFSET_MS = 330 * 60 * 1000;
    const NOTICE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
    // day: the day the boxes are for (as the server reported it, when it did).
    // saved: what the server holds for that day, to tell unsaved typing apart.
    const noticeEditor = { day: "", saved: { today: "", tomorrow: "" }, timer: null };

    function istDay() {
        return new Date(Date.now() + NOTICE_IST_OFFSET_MS).toISOString().slice(0, 10);
    }

    function daysBetween(fromDay, toDay) {
        return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / NOTICE_DAY_MS);
    }

    // The server's midnight rule (effectiveNotice in server/lib/notices.js),
    // applied `days` days later.
    function noticesAfter(notices, days) {
        if (!(days > 0)) return { today: notices.today, tomorrow: notices.tomorrow };
        return { today: days === 1 ? notices.tomorrow : "", tomorrow: "" };
    }

    function noticeFields() {
        return {
            today: document.getElementById('todayMsg')?.value || "",
            tomorrow: document.getElementById('tomorrowMsg')?.value || ""
        };
    }

    function setNoticeFields(todayMessage, tomorrowMessage) {
        const today = document.getElementById('todayMsg');
        const tomorrow = document.getElementById('tomorrowMsg');
        if (today) today.value = todayMessage;
        if (tomorrow) tomorrow.value = tomorrowMessage;
    }

    function hasUnsavedNotices() {
        const fields = noticeFields();
        return fields.today !== noticeEditor.saved.today || fields.tomorrow !== noticeEditor.saved.tomorrow;
    }

    function scheduleNoticeMidnight() {
        clearTimeout(noticeEditor.timer);
        if (!noticeEditor.day) return;
        const untilMidnight = NOTICE_DAY_MS - (Date.now() + NOTICE_IST_OFFSET_MS) % NOTICE_DAY_MS;
        noticeEditor.timer = setTimeout(moveNoticesOnAfterMidnight, untilMidnight + 2000);
    }

    // Line breaks as a text box reports them, so that saved text compares equal
    // to the same text shown in a box.
    function asBoxText(text) {
        return String(text || "").replace(/\r\n?/g, "\n");
    }

    // Records what the server holds for `day` and arms the move at the next midnight.
    function rememberSavedNotices(day, notices) {
        noticeEditor.day = NOTICE_DAY_PATTERN.test(day || "") ? day : istDay();
        noticeEditor.saved = { today: asBoxText(notices.today), tomorrow: asBoxText(notices.tomorrow) };
        scheduleNoticeMidnight();
    }

    function showSavedNotices(day, notices) {
        setNoticeFields(notices.today, notices.tomorrow);
        rememberSavedNotices(day, notices);
    }

    // Untouched boxes move on at midnight exactly as the notice board does, with
    // no request. Boxes with unsaved typing are left alone: the server refuses to
    // save them for the new day, and saveNotices() moves them on then.
    function moveNoticesOnAfterMidnight() {
        if (!noticeEditor.day) return;
        const days = daysBetween(noticeEditor.day, istDay());
        if (days > 0 && !hasUnsavedNotices()) {
            showSavedNotices(istDay(), noticesAfter(noticeEditor.saved, days));
        } else {
            scheduleNoticeMidnight();
        }
    }

    function resetNoticeEditor() {
        clearTimeout(noticeEditor.timer);
        noticeEditor.day = "";
        noticeEditor.saved = { today: "", tomorrow: "" };
        setNoticeFields("", "");
    }

    // A phone that slept through midnight runs late timers only after it wakes.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') moveNoticesOnAfterMidnight();
    });

    // Resolves to true when the notices were loaded. A society that has never
    // saved a notice answers 404, which just means both fields are empty.
    async function loadNoticeData() {
        const society = assignedSociety;
        if (!society) return false;
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/notices/${society}`);
            if (!res.ok && res.status !== 404) return false;
            const data = await res.json().catch(() => ({}));
            // The master switched society meanwhile; that society's load fills the fields.
            if (society !== assignedSociety) return true;
            showSavedNotices(data.date, res.ok
                ? { today: data.todayMessage || "", tomorrow: data.tomorrowMessage || "" }
                : { today: "", tomorrow: "" });
            return true;
        } catch (err) {
            console.error("Failed loading notice data:", err);
            return false;
        }
    }

    // Why the server refused, in the admin's terms. Every refusal from the API
    // carries its reason; only an expired sign-in needs saying differently.
    function noticeRefusal(res, data) {
        if (res.status === 401) return "Your sign-in has expired: sign out, sign in again and retry.";
        return data.error || `The server answered with error ${res.status}.`;
    }

    async function saveNotices(button) {
        const society = assignedSociety;
        if (!society) return window.showModal("Your admin account is not assigned to a society yet.");
        const fields = noticeFields();
        button.disabled = true;
        try {
            let res;
            try {
                res = await authenticatedFetch(`${API_BASE_URL}/notices/${society}`, {
                    method: 'POST',
                    body: JSON.stringify({
                        todayMessage: fields.today,
                        tomorrowMessage: fields.tomorrow,
                        forDate: noticeEditor.day || istDay()
                    })
                });
            } catch (err) {
                console.error("Saving notices failed:", err);
                // A request that gave up waiting may still have been saved.
                window.showModal("Could not reach the server, so the notices may not have been saved. Check your internet connection and press Update notices again.");
                return;
            }
            const data = await res.json().catch(() => ({}));
            const sameSociety = society === assignedSociety;
            if (res.ok) {
                if (sameSociety) rememberSavedNotices(data.date, fields);
                window.showModal("Notices updated successfully!");
                return;
            }
            if (res.status === 409 && data.code === 'notice-day-changed' && sameSociety) {
                // Midnight passed while the admin was typing. Nothing was saved:
                // move the typed notices on a day, as the notice board did, and
                // let the admin check them before saving again.
                const serverDay = NOTICE_DAY_PATTERN.test(data.date || "") ? data.date : istDay();
                const days = noticeEditor.day ? daysBetween(noticeEditor.day, serverDay) : NaN;
                if (days === 1) {
                    const moved = noticesAfter(fields, 1);
                    setNoticeFields(moved.today, moved.tomorrow);
                }
                // What the server shows for the new day: the saved notices moved on.
                rememberSavedNotices(serverDay, noticesAfter(noticeEditor.saved, days));
                window.showModal(days === 1
                    ? "It's past midnight, so the notices have moved on a day, as on the notice board: Tomorrow's notice is now in Today's notice. Nothing was saved yet. Check both boxes, then press Update notices again."
                    : "The day has changed since these notices were opened. Nothing was saved yet. Check both boxes, then press Update notices again.");
                return;
            }
            window.showModal(`The notices were not saved. ${noticeRefusal(res, data)}`);
        } finally {
            button.disabled = false;
        }
    }

    async function clearNotices(button) {
        const society = assignedSociety;
        if (!society) return window.showModal("Your admin account is not assigned to a society yet.");
        button.disabled = true;
        try {
            let res;
            try {
                res = await authenticatedFetch(`${API_BASE_URL}/notices/${society}`, { method: 'DELETE' });
            } catch (err) {
                console.error("Clearing notices failed:", err);
                window.showModal("Could not reach the server, so the notices may not have been cleared. Check your internet connection and try again.");
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                window.showModal(`The notices were not cleared. ${noticeRefusal(res, data)}`);
                return;
            }
            if (society === assignedSociety) showSavedNotices(data.date, { today: "", tomorrow: "" });
            window.showModal("Notice deleted.");
        } finally {
            button.disabled = false;
        }
    }

    document.getElementById('masterSavePhoneBtn')?.addEventListener('click', async () => {
        const newPhone = document.getElementById('masterPhoneInput').value.trim();
        // The Contact link opens wa.me/<number>, which needs the country code
        // (a 10-digit number is taken as Indian, +91).
        if (!newPhone || (teamContact() && !teamContact().normalisePhone(newPhone))) {
            return window.showModal("Please enter the team's WhatsApp number with its country code, for example 91 98765 43210.");
        }
        
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/config`, {
                method: 'POST',
                body: JSON.stringify({ teamPhone: newPhone })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                window.showModal(`The team phone was not saved. ${data.error || `The server answered ${res.status}.`}`);
                return;
            }
            // The Contact link (on this page and, through this device's saved
            // copy, on the next pages opened) switches to the new number at once.
            teamContact()?.set(newPhone);
            window.showModal(`Team WhatsApp phone updated and saved to database: ${newPhone}`);
        } catch (err) {
            console.error("Error saving team phone:", err);
            window.showModal("Failed to save phone number.");
        }
    });

    document.getElementById('saveAllFacilityNamesBtn')?.addEventListener('click', saveAllFacilityNames);

    const timeContainer = document.getElementById('bookingTimeContainer');
    if (timeContainer) {
        timeContainer.innerHTML = `
            <div class="time-field">
                <label for="startHour">Start time</label>
                ${buildTimeDropdownHTML('start')}
            </div>
            <div class="time-field">
                <label for="endHour">End time</label>
                ${buildTimeDropdownHTML('end')}
            </div>
        `;
    }

    // The active society changed: clear the master's limit and flat-list editors
    // and drop any load still running for the previous society. Saving stays
    // blocked until the card has loaded the new society's values.
    function resetBulkSection() {
        limitEditorGeneration += 1;
        flatEditorGeneration += 1;
        limitEditorSociety = '';
        flatEditorSociety = '';
        ['max4WheelerInput', 'max2WheelerInput', 'maxTotalVehiclesInput', 'flatsInput'].forEach(id => {
            const input = document.getElementById(id);
            if (input) input.value = '';
        });
        ['maxTotalVehiclesInput', 'saveTotalVehiclesBtn', 'flatsInput', 'flatCsvFile', 'saveFlatsBtn'].forEach(id => {
            const control = document.getElementById(id);
            if (control) control.disabled = true;
        });
    }

    // What each card fetches when it is opened (see "Cards open on demand").
    // Cards that only hold forms or buttons (search, guards, danger zone and
    // the master's controls, jobs and spin counts) fetch nothing until a
    // button inside them is pressed.
    registerSection('vehicleForm', { load: loadSocietyFlats, reset: resetFlatOptions });
    registerSection('notices', { load: loadNoticeData, reset: resetNoticeEditor });
    registerSection('facilityNames', {
        load: async () => Boolean(await loadFacilitiesDropdown()),
        reset: () => ['F1', 'F2', 'F3', 'F4', 'F5'].forEach(fId => {
            const input = document.getElementById(`name_${fId}`);
            if (input) input.value = '';
        })
    });
    registerSection('booking', {
        // One facility-names request serves both the picker and the list.
        load: async () => {
            const names = await loadFacilitiesDropdown();
            const listed = await loadActiveBookings(names || undefined);
            return Boolean(names) && listed;
        },
        reset: () => {
            const select = document.getElementById('facilitySelect');
            if (select) select.innerHTML = '';
            const list = document.getElementById('active-bookings-list');
            if (list) list.innerHTML = '';
        }
    });
    registerSection('bulk', {
        // Only the master's part of this card (vehicle limits and the flat list)
        // has data; a society admin's card is just the CSV tools.
        load: async () => {
            if (!isMasterAdminUser) return true;
            const [limits, flats] = await Promise.all([loadSocietyLimits(), loadFlatNumbers()]);
            return limits && flats;
        },
        reset: resetBulkSection
    });

    onAuthStateChanged(auth, async (user) => {
        if (user) {
            try {
                // Ensure Firebase auth session exists before running authenticated requests
                const token = await user.getIdToken(true);
                if (!token) {
                    console.warn("User authenticated, but failed to retrieve a valid ID token.");
                    return;
                }

                const res = await authenticatedFetch(`${API_BASE_URL}/admins?email=${encodeURIComponent(user.email)}`);
                if (res.ok) {
                    const adminData = await res.json();
                    assignedSociety = adminData.society || "";
                    assignedSocietyId = adminData.societyId || "";
                    isMasterAdminUser = adminData.isMaster || false;

                    // The Danger zone pages open in a new tab, where the Firebase
                    // session may not be restored yet. Hand the society (read from
                    // the server, never from the URL) over so those pages can name
                    // it immediately.
                    window.OwRequestContext?.save({
                        society: assignedSociety,
                        societyId: assignedSocietyId,
                        email: user.email,
                        isMaster: isMasterAdminUser
                    });

                    document.getElementById('login-section').style.display = 'none';
                    document.getElementById('search-section').style.display = 'block';
                    document.getElementById('data-section').style.display = 'block';

                    applyMasterOnlyVisibility(isMasterAdminUser);
                    if (isMasterAdminUser) {
                        localStorage.setItem("isAdminMaster", "true");

                        const masterPanel = document.getElementById('master-admin-panel');
                        if (masterPanel) {
                            masterPanel.style.display = 'block';
                            document.getElementById('masterSocietyInput').value = assignedSociety;
                            showTeamPhone(document.getElementById('masterPhoneInput'));
                        }

                        // Display the Spin Count Analytics Section specifically for MasterAdmin
                        const spinSection = document.getElementById('masterAdminSpinSection');
                        if (spinSection) spinSection.style.display = 'block';

                        // On-demand maintenance jobs (no scheduled Cloud Run job)
                        const maintenanceSection = document.getElementById('masterMaintenanceSection');
                        if (maintenanceSection) maintenanceSection.style.display = 'block';
                    }
                    
                    // Nothing else is fetched at sign-in: every card loads its
                    // own data when the admin opens it.
                    societyChanged();
                    if (!assignedSociety) console.warn("Admin profile loaded, but no society assigned.");
                } else {
                    // Signed in, but this account holds no admin membership.
                    window.showModal(NOT_ADMIN_MESSAGE);
                    signOut(auth);
                }
            } catch (e) {
                window.showModal("Error verifying admin profile.");
            }
        } else {
            document.getElementById('login-section').style.display = 'block';
            document.getElementById('search-section').style.display = 'none';
            document.getElementById('data-section').style.display = 'none';
            closeAllSections();
        }
    });

    document.getElementById('loginBtn')?.addEventListener('click', async () => {
        const emailInput = document.getElementById('email');
        const passInput = document.getElementById('pass');

        if (!emailInput || !passInput) return;

        const email = emailInput.value.trim().toLowerCase();
        const pass = passInput.value.trim();

        if (!email || !pass) {
            window.showModal("Please enter email id and password");
            return;
        }

        if (!isPlausibleEmail(email)) {
            window.showModal("Please enter a valid email id.");
            return;
        }

        // 1. Is this address actually a society admin? Checked before the password
        //    is sent, so an ordinary Firebase account is turned away with a clear
        //    message instead of briefly signing in.
        const loginBtn = document.getElementById('loginBtn');
        if (loginBtn) loginBtn.disabled = true;
        try {
            const role = await lookupStaffRole(email);
            if (!role) {
                window.showModal(NOT_ADMIN_MESSAGE);
                return;
            }
            if (role === 'guard') {
                window.showModal(GUARD_NOT_ADMIN_MESSAGE);
                return;
            }
        } catch (e) {
            window.showModal("Could not check whether this email is an admin. Check your connection and try again.");
            return;
        } finally {
            if (loginBtn) loginBtn.disabled = false;
        }

        try {
            await signInWithEmailAndPassword(auth, email, pass);

            localStorage.setItem("adminLoggedIn", "true");
            window.showModal("Login successful");
        } catch (e) {
            console.error("Full Login Error:", e);
            let userMsg = "Login error: " + (e.message || e);
            if (e.code === 'auth/invalid-credential' || e.code === 'auth/wrong-password' || e.code === 'auth/user-not-found' || e.code === 'auth/invalid-email') {
                userMsg = "Wrong email or password entered.";
            }
            window.showModal(userMsg);
        }
    });

    // Forgot password: a 6-digit code is emailed to a registered admin address
    // (valid for 2 minutes), and a matching code lets them choose a new
    // password. The dialog lives in password-reset.js, shared with the guard
    // page; an unregistered address gets "No such email id exists.".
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
                email, portal: 'admin', apiBase: API_BASE_URL, fetch: authenticatedFetch,
                showModal: window.showModal, returnFocus: button
            });
        } finally {
            button.disabled = false;
        }
    });

    document.getElementById('logoutBtn')?.addEventListener('click', () => signOut(auth));

    document.getElementById('postNoticeBtn')?.addEventListener('click', e => saveNotices(e.currentTarget));
    document.getElementById('deleteNoticeBtn')?.addEventListener('click', e => clearNotices(e.currentTarget));

    window.updateFacilityName = async (fId) => {
        const newName = document.getElementById(`name_${fId}`).value.trim();
        if (!newName) return window.showModal("Please enter a name.");
        
        await authenticatedFetch(`${API_BASE_URL}/facilities/${assignedSociety}`, {
            method: 'POST',
            body: JSON.stringify({ [fId]: newName })
        });
        window.showModal(`${fId} updated to ${newName}`);
        loadFacilitiesDropdown(); 
    }; 

    async function saveAllFacilityNames() {
        const data = {
            F1: document.getElementById('name_F1').value,
            F2: document.getElementById('name_F2').value,
            F3: document.getElementById('name_F3').value,
            F4: document.getElementById('name_F4').value,
            F5: document.getElementById('name_F5').value
        };
        
        await authenticatedFetch(`${API_BASE_URL}/facilities/${assignedSociety}`, {
            method: 'POST',
            body: JSON.stringify(data)
        });
        window.showModal("Facility names updated!");
        loadFacilitiesDropdown(); 
    }

    // Fills the Facility names card and the Book a facility picker. Resolves to
    // the names, or null when they could not be loaded.
    async function loadFacilitiesDropdown() {
        const society = assignedSociety;
        if (!society) return null;
        let res;
        try {
            res = await authenticatedFetch(`${API_BASE_URL}/facilities/${society}`);
        } catch (err) {
            console.error("Failed loading facility names:", err);
            return null;
        }
        const data = res.ok ? ((await res.json().catch(() => null)) || {}) : {};
        // The master switched society meanwhile; that society's load fills the card.
        if (society !== assignedSociety) return res.ok ? data : null;
        const select = document.getElementById('facilitySelect');
        if (select) {
            select.innerHTML = ['F1', 'F2', 'F3', 'F4', 'F5'].map(fId =>
                `<option value="${fId}">${fId}: ${escapeText(data[fId] || `Not Assigned (${fId})`)}</option>`).join('');
        }
        ['F1', 'F2', 'F3', 'F4', 'F5'].forEach(fId => {
            const input = document.getElementById(`name_${fId}`);
            if (input) input.value = data[fId] || "";
        });
        return res.ok ? data : null;
    }

    document.getElementById('bookFacilityBtn')?.addEventListener('click', async () => {
        const fId = document.getElementById('facilitySelect').value;
        const dateInput = document.getElementById('bookingDate');
        const date = dateInput.value; 
        
        const startT = getSelectedTimeString('start'); 
        const endT = getSelectedTimeString('end');     

        if (!date || !startT || !endT) return window.showModal("Please select a date and valid start/end times.");

        const todayStr = new Date().toISOString().split('T')[0];
        const maxDate = new Date();
        maxDate.setMonth(maxDate.getMonth() + 6);
        const maxDateStr = maxDate.toISOString().split('T')[0];

        if (date < todayStr || date > maxDateStr) {
            return window.showModal("Bookings are only allowed from today up to 6 months in advance.");
        }

        if (endT <= startT) return window.showModal("The end time must be after the start time.");

        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/bookings`, {
                method: 'POST',
                body: JSON.stringify({
                    society: assignedSociety,
                    facilityId: fId,
                    start: `${date}T${startT}:00`,
                    end: `${date}T${endT}:00`
                })
            });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || `Booking failed (${res.status})`);
            }
            window.showModal("Booking created successfully!");
            loadActiveBookings();
        } catch (err) {
            window.showModal("Failed to create booking: " + (err.message || err));
        }
    });

    window.deleteBooking = async (bookingDocId) => {
        if (!bookingDocId) return;
        window.confirmAction("Delete this booking? This cannot be undone.", async () => {
            try {
                const res = await authenticatedFetch(`${API_BASE_URL}/bookings/${encodeURIComponent(bookingDocId)}`, { method: 'DELETE' });
                if (!res.ok) {
                    const body = await res.json().catch(() => ({}));
                    throw new Error(body.error || `Delete failed (${res.status})`);
                }
                window.showModal("Booking deleted.");
                loadActiveBookings();
            } catch (err) {
                window.showModal("Failed to delete booking: " + (err.message || err));
            }
        });
    };

    document.getElementById('importBtn')?.addEventListener('click', async () => {
        const file = document.getElementById('excelInput').files[0];
        if (!file) return window.showModal("Choose the CSV file to import.");
        if (!assignedSociety) return window.showModal("Your admin account is not assigned to a society yet.");

        const button = document.getElementById('importBtn');
        if (button) button.disabled = true;
        const report = document.getElementById('import-report');
        if (report) report.innerHTML = "<p class='small' style='color: var(--ow-muted);'>Reading and importing…</p>";

        try {
            const text = await readFileText(file);
            const rows = parseVehicleCsv(text);
            if (!rows.length) throw new Error("No vehicle rows found. The first line should be the header row.");

            clearVehicleSearchCache();
            const res = await authenticatedFetch(`${API_BASE_URL}/vehicles/import`, {
                method: 'POST',
                body: JSON.stringify({ society: assignedSociety, rows })
            });
            const summary = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(summary.error || `Import failed (${res.status})`);

            renderImportReport(summary);
            window.showModal(importHeadline(summary));
            // Registry changed: refresh whatever the admin is looking at.
            if (registryCache.size) refreshVehicleSearchResults();
        } catch (err) {
            if (report) report.innerHTML = "";
            window.showModal("Import failed: " + (err.message || err));
        } finally {
            if (button) button.disabled = false;
        }
    });

    // --- Danger zone: deletion request pages --------------------------------
    // The buttons hand the resolved society over before opening the page in a
    // new tab, so the request is named after this admin's society even while
    // the new tab is still restoring the Firebase session. Signing is still
    // required: the pages read the society from their own /api/admins/me call
    // and only fall back to this hand-off (see request-context.js).
    function openDeletionRequest(path) {
        if (!assignedSociety) {
            window.showModal("Your admin account is not assigned to a society yet. Ask the Owl Watcher team to assign it before requesting a deletion.");
            return;
        }
        window.OwRequestContext?.save({
            society: assignedSociety,
            societyId: assignedSocietyId,
            email: (auth.currentUser && auth.currentUser.email) || "",
            isMaster: isMasterAdminUser
        });
        // Opened from a click, so the popup blocker allows it; a blocked popup
        // still gets the page in the same tab.
        const opened = window.open(path, '_blank', 'noopener');
        if (!opened) window.location.href = path;
    }

    document.getElementById('openDataDeleteBtn')?.addEventListener('click', () => openDeletionRequest('deletedata.html'));
    document.getElementById('openAccountDeleteBtn')?.addEventListener('click', () => openDeletionRequest('delete.html'));

    document.getElementById('approveAdBtn')?.addEventListener('click', async () => {
        const adKey = document.getElementById('adApprovalKey').value.trim().toUpperCase();
        await authenticatedFetch(`${API_BASE_URL}/ads/${adKey}`, {
            method: 'PATCH',
            body: JSON.stringify({ societyApproved: true })
        });
        window.showModal("Ad Approved!");
        window.open(`https://wa.me/${teamPhoneNow()}?text=${encodeURIComponent(`Admin of ${assignedSociety} approved Ad: ${adKey}`)}`);
    });

    document.getElementById('exportBtn')?.addEventListener('click', async () => {
        if (!assignedSociety) return;
        try {
            const res = await authenticatedFetch(`${API_BASE_URL}/vehicles?societyName=${encodeURIComponent(assignedSociety)}`);
            const vehicles = await res.json();
            if (vehicles.length === 0) return window.showModal("No data to export.");

            let csv = "VehicleNumber,FlatNumber/Name,ResidentType,MobileNumber,VehicleType\n";
            vehicles.forEach(data => {
                csv += `${data.vehicleNumber},${data.flatNumber},${data.residentType || 'Owner'},${data.mobileNumber},${data.vehicleType}\n`;
            });

            window.downloadCSV(csv, `${assignedSociety}_vehicles.csv`);
        } catch (err) {
            window.showModal("Export failed.");
        }
    });

    // --- Bulk delete from a CSV ---------------------------------------------
    // The confirm button used to call window.confirmDelete, which nothing set
    // unless this handler ran first, so the dialog's Confirm did nothing. Both
    // entry points (the danger-zone button and the one under the CSV picker)
    // now share one flow: confirm, post the plates once, then report.
    async function runBulkVehicleDelete() {
        const file = document.getElementById('excelInput').files[0];
        if (!file) return window.showModal("Choose the CSV file listing the vehicles to delete.");
        if (!assignedSociety) return window.showModal("Your admin account is not assigned to a society yet.");
        window.confirmAction(`Delete every vehicle listed in "${file.name}" from ${assignedSociety}? This cannot be undone.`, async () => {
            const button = document.getElementById('bulkDeleteTopBtn');
            const report = document.getElementById('bulk-delete-report');
            if (button) button.disabled = true;
            if (report) report.innerHTML = "<p class='small' style='color: var(--ow-muted);'>Deleting the listed vehicles…</p>";

            try {
                const text = await readFileText(file);
                const plates = parseVehiclePlateCsv(text);
                if (!plates.length) throw new Error("No vehicle numbers found in the file.");

                const res = await authenticatedFetch(`${API_BASE_URL}/vehicles/bulk-delete`, {
                    method: 'POST',
                    body: JSON.stringify({ society: assignedSociety, plates })
                });
                const summary = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(summary.error || `Bulk delete failed (${res.status})`);

                renderBulkDeleteReport(summary);
                window.showModal(bulkDeleteHeadline(summary));
                // The registry changed under any open search results.
                const results = document.getElementById('admin-results');
                if (results && registryCache.size) {
                    registryCache.clear();
                    if (document.getElementById('adminSearch').value.trim()) document.getElementById('adminSearchBtn')?.click();
                }
            } catch (err) {
                if (report) report.innerHTML = "";
                window.showModal("Bulk delete failed: " + (err.message || err));
            } finally {
                if (button) button.disabled = false;
            }
        });
    }

    document.getElementById('bulkDeleteTopBtn')?.addEventListener('click', runBulkVehicleDelete);
    // The master-only danger-zone button keeps its original id and behaviour.
    document.getElementById('bulkDeleteBtn')?.addEventListener('click', runBulkVehicleDelete);

});