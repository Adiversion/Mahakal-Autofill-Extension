// Mahakal Darshan Autofill — Smart Content Script Engine
// Designed for shrimahakaleshwar.mp.gov.in (Bhasma Aarti & Shighra / Protocol Darshan)
// ETHICAL & SAFE: Strictly fills devotee & contact form fields only.
// NEVER touches CAPTCHA, OTP, or payment/submit buttons.
(() => {
  if (window.__mahakalAutofillLoaded) return;
  window.__mahakalAutofillLoaded = true;

  // Fields we MUST NEVER touch (security & compliance invariant)
  const FORBIDDEN_PATTERN = /\b(captcha|capcha|otp|verification.?code|security.?code|cvv|card.?no|upi|pin.?number|password|passwd)\b/i;

  const FIELD_RULES = {
    // Devotee fields
    name: {
      attrs: [/devotee.?name|bhakt.?name|yatri.?name|visitor.?name|pilgrim.?name|member.?name|full.?name|applicant.?name|txtname|person.?name|^name$|name_?\d/i],
      labels: [/devotee\s*name|full\s*name|pilgrim\s*name|visitor\s*name|applicant\s*name|bhakt|name\s*as\s*per|(^|\|\s*)name(\s*\||$)/i],
      exclude: [/father|husband|guardian|mother|city|state|bank|temple|file|photo|id\s*proof/i],
    },
    fatherName: {
      attrs: [/father|husband|guardian|parent.?name|care.?of|s_o|w_o/i],
      labels: [/father|husband|guardian|s\/o|w\/o|d\/o/i],
      exclude: [],
    },
    dob: {
      attrs: [/dob|date.?of.?birth|birth.?date|bdate/i],
      labels: [/date\s*of\s*birth|d\.?o\.?b|birth\s*date/i],
      exclude: [/visit|booking|darshan|aarti/i],
    },
    age: {
      attrs: [/\bage\b|txtage|devotee.?age|member.?age|visitor.?age|yrs|years/i],
      labels: [/\bage\b|age\s*\(in\s*years\)|years/i],
      exclude: [/image|page|stage|message|village|package/i],
    },
    gender: {
      attrs: [/gender|sex|ddl.?gender|cmb.?gender/i],
      labels: [/\bgender\b|\bsex\b/i],
      exclude: [],
    },
    relation: {
      attrs: [/relation|relationship|rel_?type/i],
      labels: [/relation|relationship/i],
      exclude: [],
    },
    idType: {
      attrs: [/id.?proof.?type.?id|id.?type|id.?proof.?type|photo.?id.?type|proof.?type|document.?type|doc.?type|identity.?type|ddl.?id|proofs|selectedproof/i],
      labels: [/id\s*proof\s*type|id\s*type|identity\s*(proof|type)|document\s*type|select\s*id|govt\.?\s*id/i],
      exclude: [/number|no\.|num|file|upload|image|photo/i],
    },
    idNumber: {
      attrs: [/id.?proof.?number|idproofnum|aadhaar|aadhar|uidai|photo.?id.?number|id.?no|id.?num|id.?number|id.?proof.?no|proof.?no|proof.?id|document.?no|doc.?no|identity.?no|card.?no/i],
      labels: [/aadhaar|aadhar|id\s*(proof\s*)?(number|no)|document\s*(number|no)|identity\s*(number|no)|govt\.?\s*id\s*no/i],
      exclude: [/mobile|phone|pin|type|file|upload|image|photo/i],
    },
    photoFile: {
      attrs: [/devotee.?photo|pilgrim.?photo|profile.?photo|passport.?photo|user.?photo|selfie|img.?photo|file.?photo|photo/i],
      labels: [/devotee\s*photo|passport\s*photo|photograph|your\s*photo|upload\s*photo|profile\s*pic/i],
      exclude: [/id\s*proof|aadhaar|aadhar|document|card|identity/i],
    },
    idScanFile: {
      attrs: [/id.?file|id.?proof.?file|id.?upload|id.?image|id.?photo|aadhaar.?file|aadhar.?file|doc.?file|document.?upload|proof.?upload/i],
      labels: [/id\s*proof|upload\s*id|aadhaar|aadhar|document\s*(upload|copy|image|photo)|identity\s*card/i],
      exclude: [],
    },
    // Contact / Address fields
    mobile: {
      attrs: [/mobile|mob.?no|phone|contact.?no|whatsapp|tel/i],
      labels: [/mobile|phone|contact\s*no|whatsapp/i],
      exclude: [/otp|alternate.?email/i],
    },
    email: {
      attrs: [/email|e_?mail|mail.?id/i],
      labels: [/e-?mail/i],
      exclude: [],
    },
    address: {
      attrs: [/address|addr|street|locality|house.?no|residential/i],
      labels: [/address|street|locality|residential/i],
      exclude: [/email|ip|mac/i],
    },
    city: {
      attrs: [/city|district|town|taluka|tehsil/i],
      labels: [/city|district|town/i],
      exclude: [],
    },
    state: {
      attrs: [/\bstate\b|ddl.?state|province/i],
      labels: [/\bstate\b/i],
      exclude: [/statement|status/i],
    },
    pincode: {
      attrs: [/pin.?code|postal|zip|txtpin/i],
      labels: [/pin\s*code|pincode|postal|zip/i],
      exclude: [/\b(upi|atm|mpin|tpin)\b/i],
    },
    country: {
      attrs: [/country|nation/i],
      labels: [/country|nationality/i],
      exclude: [],
    },
    gotra: {
      attrs: [/gotra|gothram/i],
      labels: [/gotra|gothram|गोत्र/i],
      exclude: [],
    },
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el || el.disabled) return false;
    if (el.type === 'hidden') return false;

    let anc = el.parentElement;
    while (anc && anc !== document.body) {
      const as = window.getComputedStyle(anc);
      if (as.display === 'none' || as.visibility === 'hidden') return false;
      anc = anc.parentElement;
    }

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      if (el.type === 'file') {
        return Boolean(el.closest('.photo-upload-box, label, .visitor_row, form'));
      }
      return false;
    }
    return true;
  }

  function cleanText(s) {
    return String(s || '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  }

  function getFieldLabelText(el) {
    const parts = [];
    const id = el.getAttribute('id');
    if (id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (lbl) parts.push(cleanText(lbl.textContent));
    }

    const closestLabel = el.closest('label');
    if (closestLabel) parts.push(cleanText(closestLabel.textContent));

    if (el.getAttribute('aria-label')) parts.push(cleanText(el.getAttribute('aria-label')));
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const refId of labelledBy.split(/\s+/)) {
        const refEl = document.getElementById(refId);
        if (refEl) parts.push(cleanText(refEl.textContent));
      }
    }

    if (el.getAttribute('placeholder')) parts.push(cleanText(el.getAttribute('placeholder')));
    if (el.getAttribute('title')) parts.push(cleanText(el.getAttribute('title')));

    const matField = el.closest('mat-form-field, .mat-mdc-form-field, .mat-form-field');
    if (matField) {
      const matLbl = matField.querySelector('mat-label, .mdc-floating-label, label');
      if (matLbl) parts.push(cleanText(matLbl.textContent));
    }

    const parent = el.parentElement;
    if (parent) {
      const siblingControls = parent.querySelectorAll('input:not([type="hidden"]), select, textarea');
      if (siblingControls.length === 1) {
        const directLabel = parent.querySelector('label, .form-label, .control-label, span.label');
        if (directLabel && !directLabel.contains(el)) {
          parts.push(cleanText(directLabel.textContent));
        }
      }
      const prev = el.previousElementSibling;
      if (prev && ['LABEL', 'SPAN', 'P', 'DIV', 'TH', 'TD'].includes(prev.tagName) && prev.textContent.length < 60) {
        parts.push(cleanText(prev.textContent));
      }
    }

    const td = el.closest('td');
    if (td) {
      const tr = td.closest('tr');
      const table = td.closest('table');
      if (tr && table) {
        const colIdx = Array.from(tr.children).indexOf(td);
        const ths = table.querySelectorAll('thead th, tr:first-child th');
        if (ths[colIdx]) parts.push(cleanText(ths[colIdx].textContent));
      }
    }

    return [...new Set(parts.filter(Boolean))].join(' | ');
  }

  function getFieldAttrSignature(el) {
    return [
      el.getAttribute('name'),
      el.getAttribute('id'),
      el.getAttribute('ng-model'),
      el.getAttribute('formcontrolname'),
      el.getAttribute('data-field'),
      el.getAttribute('autocomplete'),
    ]
      .filter(Boolean)
      .join(' ');
  }

  function classifyField(el) {
    const attrs = getFieldAttrSignature(el);
    const label = getFieldLabelText(el);
    const combined = `${attrs} ${label}`;

    if (FORBIDDEN_PATTERN.test(combined)) return null;

    if (el.type === 'file') {
      if (FIELD_RULES.idScanFile.attrs.some((r) => r.test(attrs)) || FIELD_RULES.idScanFile.labels.some((r) => r.test(label))) {
        return 'idScanFile';
      }
      if (FIELD_RULES.photoFile.attrs.some((r) => r.test(attrs)) || FIELD_RULES.photoFile.labels.some((r) => r.test(label))) {
        return 'photoFile';
      }
      return 'photoFile';
    }

    if (el.type === 'date') {
      if (FIELD_RULES.dob.exclude.some((r) => r.test(combined))) return null;
      return 'dob';
    }

    const order = [
      'fatherName', 'dob', 'idType', 'idNumber', 'gender', 'relation', 'age', 'name',
      'mobile', 'email', 'pincode', 'state', 'city', 'country', 'gotra', 'address',
    ];

    for (const key of order) {
      const rule = FIELD_RULES[key];
      if (rule.exclude.some((r) => r.test(attrs))) continue;
      if (rule.attrs.some((r) => r.test(attrs))) {
        return key;
      }
    }

    for (const key of order) {
      const rule = FIELD_RULES[key];
      if (rule.exclude.some((r) => r.test(combined))) continue;
      if (rule.labels.some((r) => r.test(label))) {
        return key;
      }
    }

    return null;
  }

  function getUniqueSelector(el) {
    if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) {
      return `#${CSS.escape(el.id)}`;
    }
    const marker = `rp-mk-${Math.random().toString(36).slice(2, 9)}`;
    el.setAttribute('data-mahakal-fill-id', marker);
    return `[data-mahakal-fill-id="${marker}"]`;
  }

  function matchSelectOption(selectEl, desiredValue, fieldKey) {
    const target = String(desiredValue || '').trim().toLowerCase();
    if (!target) return null;

    const aliases = {
      gender: {
        male: ['male', 'm', 'purush', 'mr'],
        female: ['female', 'f', 'mahila', 'ms', 'mrs'],
        other: ['other', 'transgender', 't', 'o'],
      },
      idType: {
        'aadhaar card': ['aadhaar', 'aadhar', 'adhar', 'uid', 'uidai'],
        'voter id': ['voter', 'epic', 'election'],
        passport: ['passport'],
        'driving license': ['driving', 'dl', 'licence', 'license'],
        'pan card': ['pan'],
      },
      relation: {
        spouse: ['wife', 'husband', 'spouse'],
        wife: ['wife', 'spouse'],
        husband: ['husband', 'spouse'],
        other: ['friends', 'other'],
        friends: ['friends', 'friend'],
      },
    };

    const opts = Array.from(selectEl.options).filter((o) => o.value !== '' && !/select|choose|--/i.test(o.text));

    for (const o of opts) {
      if (o.text.trim().toLowerCase() === target || o.value.trim().toLowerCase() === target) return o.value;
    }

    const aliasList = aliases[fieldKey]?.[target] || [target];
    for (const o of opts) {
      const txt = o.text.trim().toLowerCase();
      const val = o.value.trim().toLowerCase();
      if (aliasList.some((a) => txt.includes(a) || val === a)) return o.value;
    }

    for (const o of opts) {
      const txt = o.text.trim().toLowerCase();
      if (txt.includes(target) || target.includes(txt)) return o.value;
    }
    return null;
  }

  function formatDateForInput(isoDob, el) {
    if (!isoDob) return '';
    if (el.type === 'date') return isoDob;
    const m = isoDob.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return isoDob;
    const ph = (el.getAttribute('placeholder') || '').toLowerCase();
    if (ph.includes('dd-mm-yyyy')) return `${m[3]}-${m[2]}-${m[1]}`;
    return `${m[3]}/${m[2]}/${m[1]}`;
  }

  async function setFileInputFromDataUrl(fileInput, docObj) {
    if (!docObj?.dataUrl) return false;
    try {
      const res = await fetch(docObj.dataUrl);
      const blob = await res.blob();
      const file = new File([blob], docObj.name || 'document.jpg', {
        type: docObj.type || 'image/jpeg',
        lastModified: Date.now(),
      });
      const dt = new DataTransfer();
      dt.items.add(file);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      highlightElement(fileInput);
      return true;
    } catch (err) {
      console.warn('[MahakalAutofill] File attach failed:', err?.message);
      return false;
    }
  }

  function highlightElement(el) {
    try {
      const prev = el.style.boxShadow;
      el.style.boxShadow = '0 0 0 2px #10b981';
      el.style.transition = 'box-shadow 0.25s ease';
      setTimeout(() => {
        el.style.boxShadow = prev || '';
      }, 2400);
    } catch (_) {}
  }

  // ─── CDP trusted-click bridge (content side) ─────────────────────────────
  // HTMLElement.click() fires an event with isTrusted === false, which some
  // Angular listeners ignore. This helper routes the click through
  // chrome.debugger (background.js) so the browser dispatches real input.
  // Falls back to .click() if CDP is unavailable (e.g. DevTools already attached).
  // The same bridge in the other direction types values as trusted keystrokes.
  async function trustedClickEl(el) {
    if (!el) return false;
    const sel = getUniqueSelector(el);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'TRUSTED_CLICK', selector: sel });
      if (!res?.ok) {
        console.warn('[MahakalAutofill] Trusted click failed:', res?.error || 'unknown');
        return false;
      }
      return true;
    } catch (err) {
      console.warn('[MahakalAutofill] Trusted click failed:', err?.message || err);
      return false;
    } finally {
      el.removeAttribute('data-mahakal-fill-id');
    }
  }
  // Typing via chrome.debugger: each character is a real key event, so Angular
  // value accessors see isTrusted === true and validation/masks/filters run.
  // Falls back to the synthetic path in setControlValue if CDP is unavailable.
  async function trustedTypeEl(el, text) {
    if (!el) return false;
    if (el.readOnly || el.disabled) return false;
    const payload = String(text ?? '');
    if (!payload) return false;
    const sel = getUniqueSelector(el);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'TRUSTED_TYPE', selector: sel, text: payload });
      if (!res?.ok) {
        console.warn('[MahakalAutofill] Trusted typing failed:', res?.error || 'unknown');
        return false;
      }
      return true;
    } catch (err) {
      console.warn('[MahakalAutofill] Trusted typing failed:', err?.message || err);
      return false;
    } finally {
      el.removeAttribute('data-mahakal-fill-id');
    }
  }
  // Native <select> selection via chrome.debugger: arrow keys on a focused
  // closed <select> produce trusted input/change events, which assigning
  // .value + new Event('change') can never do (isTrusted === false).
  async function trustedSelectEl(el, optionIndex) {
    if (!el || el.disabled) return false;
    const sel = getUniqueSelector(el);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'TRUSTED_SELECT', selector: sel, optionIndex });
      if (!res?.ok) {
        console.warn('[MahakalAutofill] Trusted select failed:', res?.error || 'unknown');
        return false;
      }
      return true;
    } catch (err) {
      console.warn('[MahakalAutofill] Trusted select failed:', err?.message || err);
      return false;
    } finally {
      el.removeAttribute('data-mahakal-fill-id');
    }
  }
  // Hold ONE debugger session for the whole fill run: Chrome's "is debugging
  // this browser" bar then appears once instead of strobing per field, and each
  // trusted action reuses that session instead of re-attaching.
  async function beginTrustedSession() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CDP_BEGIN' });
      return Boolean(res?.ok);
    } catch (_) {
      return false;
    }
  }

  function endTrustedSession() {
    try {
      chrome.runtime.sendMessage({ type: 'CDP_END' }).catch(() => {});
    } catch (_) {}
  }
  // ─────────────────────────────────────────────────────────────────────────

  function isCustomCombobox(el) {
    const tag = (el.tagName || '').toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    const popup = (el.getAttribute('aria-haspopup') || '').toLowerCase();
    return tag === 'mat-select' || role === 'combobox' || popup === 'listbox' || el.classList.contains('select2-selection');
  }

  async function setCustomDropdownValue(el, desiredValue, fieldKey) {
    const target = String(desiredValue || '').trim().toLowerCase();
    if (!target) return false;

    const aliasMap = {
      gender: { male: ['male', 'purush'], female: ['female', 'mahila'], other: ['other', 'transgender'] },
      idType: {
        'aadhaar card': ['aadhaar', 'aadhar', 'adhar', 'uid'],
        'voter id': ['voter', 'epic'],
        passport: ['passport'],
        'driving license': ['driving', 'licence', 'license', 'dl'],
        'pan card': ['pan'],
      },
      relation: {
        spouse: ['wife', 'husband', 'spouse'],
        wife: ['wife', 'spouse'],
        husband: ['husband', 'spouse'],
        other: ['friends', 'other'],
        friends: ['friends', 'friend'],
      },
    };
    const needles = aliasMap[fieldKey]?.[target] || [target];

    try {
      el.focus();
      const openedTrusted = await trustedClickEl(el);
      if (!openedTrusted) el.click();
      await sleep(180);

      const optionNodes = Array.from(
        document.querySelectorAll('mat-option, [role="option"], [role="listbox"] li, .dropdown-menu .dropdown-item, .select2-results__option')
      ).filter(isVisible);

      let chosen = optionNodes.find((n) => cleanText(n.textContent).toLowerCase() === target);
      if (!chosen) {
        chosen = optionNodes.find((n) => {
          const txt = cleanText(n.textContent).toLowerCase();
          return needles.some((needle) => txt.includes(needle));
        });
      }
      if (chosen) {
        const pickedTrusted = await trustedClickEl(chosen);
        if (!pickedTrusted) chosen.click();
        await sleep(120);
        highlightElement(el);
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function setControlValue(el, value, fieldKey) {
    if (value === undefined || value === null || value === '') return false;

    if (el.type === 'file') {
      return setFileInputFromDataUrl(el, value);
    }

    if (isCustomCombobox(el)) {
      return setCustomDropdownValue(el, value, fieldKey);
    }

    if (el.type === 'radio') {
      const target = String(value).trim().toLowerCase();
      const lbl = getFieldLabelText(el).toLowerCase();
      const val = (el.value || '').toLowerCase();
      if (val === target || lbl.includes(target) || (target === 'male' && val === 'm') || (target === 'female' && val === 'f')) {
        const pickedTrusted = await trustedClickEl(el);
        if (!pickedTrusted) el.click();
        el.checked = true;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        highlightElement(el);
        return true;
      }
      return false;
    }

    let finalVal = String(value);
    let isSelect = false;

    if (el.tagName === 'SELECT') {
      isSelect = true;
      const matched = matchSelectOption(el, finalVal, fieldKey);
      if (matched === null) return false;
      if (el.value === matched) {
        highlightElement(el);
        return true;
      }
      finalVal = matched;

      // Prefer a real (trusted) selection; the synthetic path below stays as
      // the fallback for when CDP is unavailable (e.g. DevTools attached).
      const targetIndex = Array.from(el.options || []).findIndex((o) => o.value === matched);
      if (targetIndex > 0) {
        const pickedTrusted = await trustedSelectEl(el, targetIndex);
        await sleep(40);
        if (pickedTrusted && el.value === matched) {
          highlightElement(el);
          return true;
        }
      }
    } else if (fieldKey === 'dob') {
      finalVal = formatDateForInput(finalVal, el);
    }

    // Trusted typing first: real keystrokes so the framework accepts the value.
    // Verify afterwards because masks/date widgets may reformat the text.
    if (!isSelect && el.tagName !== 'SELECT' && el.type !== 'file') {
      const typed = await trustedTypeEl(el, finalVal);
      const actual = el.isContentEditable ? cleanText(el.textContent) : String(el.value ?? '');
      if (typed && actual === finalVal) {
        highlightElement(el);
        return true;
      }
    }

    const isModernAngular = Boolean(document.querySelector('app-root, [ng-version]'));
    let mainApplied = false;
    if (!isModernAngular) {
      const selector = getUniqueSelector(el);
      try {
        const res = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { type: 'MAIN_WORLD_SET_FIELD', selector, value: finalVal, isSelect },
            (r) => resolve(r || null)
          );
        });
        mainApplied = Boolean(res?.applied);
      } catch (_) {}
      el.removeAttribute('data-mahakal-fill-id');
    }

    if (!mainApplied) {
      try {
        el.focus();

        if (isSelect && el.tagName === 'SELECT') {
          const opts = Array.from(el.options || []);
          const idx = opts.findIndex((o) => o.value === finalVal);
          if (idx >= 0) {
            opts[idx].selected = true;
            el.selectedIndex = idx;
          }
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
          if (setter) setter.call(el, finalVal);
          else el.value = finalVal;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        } else {
          let insertedNatively = false;
          const isTextEditable =
            el.tagName === 'TEXTAREA' ||
            (el.tagName === 'INPUT' &&
              !/^(date|time|month|week|color|range|checkbox|radio|file)$/i.test(el.type || 'text') &&
              !(el.type === 'number' && el.value !== ''));

          if (isTextEditable && typeof document.execCommand === 'function') {
            try {
              if (typeof el.select === 'function') el.select();
              const ok = document.execCommand('insertText', false, finalVal);
              if (ok && String(el.value) === finalVal) {
                insertedNatively = true;
              }
            } catch (_) {}
          }

          if (!insertedNatively) {
            const proto = el.tagName === 'TEXTAREA'
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, finalVal);
            else el.value = finalVal;
            try {
              el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: String(finalVal) }));
            } catch (_) {
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        }
      } catch (_) {}
    }

    highlightElement(el);
    return true;
  }

  function queryAllInteractiveControls(root) {
    return Array.from(
      root.querySelectorAll('input, select, textarea, mat-select, [role="combobox"], [aria-haspopup="listbox"]')
    ).filter(
      (el) =>
        isVisible(el) &&
        !String(el.id || '').startsWith('rp-') &&
        !String(el.id || '').startsWith('mkTimer') &&
        !el.closest('#mahakal-countdown-widget')
    );
  }

  function detectDevoteeControlGroups() {
    const devoteeFieldKeys = new Set(['name', 'age', 'dob', 'gender', 'idType', 'idNumber', 'photoFile', 'idScanFile', 'relation', 'fatherName']);

    const candidateSelectors = [
      '.visitor_row',
      '[formarrayname] > div',
      '[formarrayname] .row',
      'tbody tr',
      '.devotee-row',
      '.member-row',
      '.pilgrim-row',
      '.visitor-row',
      '.passenger-row',
      '[class*="visitor"]',
      '[class*="devotee"]',
      '[class*="member"]',
      '[class*="pilgrim"]',
      'form .row',
      'fieldset',
      '.card',
    ];

    for (const sel of candidateSelectors) {
      const nodes = Array.from(document.querySelectorAll(sel));
      const matched = nodes.filter((node) => {
        const inputs = queryAllInteractiveControls(node);
        if (inputs.length < 2) return false;
        let devHits = 0;
        for (const inp of inputs) {
          if (devoteeFieldKeys.has(classifyField(inp))) devHits++;
        }
        return devHits >= 2;
      });
      const leafMatched = matched.filter((n) => !matched.some((other) => other !== n && n.contains(other)));
      if (leafMatched.length >= 2) {
        return leafMatched.map((node) => queryAllInteractiveControls(node));
      }
    }

    const allControls = queryAllInteractiveControls(document.body);
    const byIndex = new Map();
    for (const el of allControls) {
      const key = classifyField(el);
      if (!devoteeFieldKeys.has(key)) continue;
      const sig = `${el.name || ''} ${el.id || ''}`;
      const idxMatch = sig.match(/(?:[_\[\-.]|^)([0-9]{1,2})(?:\]|$)/);
      if (idxMatch) {
        const idx = idxMatch[1];
        if (!byIndex.has(idx)) byIndex.set(idx, []);
        byIndex.get(idx).push(el);
      }
    }
    const indexedGroups = [...byIndex.entries()]
      .filter(([, ctrls]) => ctrls.length >= 2)
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([, ctrls]) => ctrls);
    if (indexedGroups.length >= 2) {
      return indexedGroups;
    }

    const nameIndices = [];
    for (let i = 0; i < allControls.length; i++) {
      if (classifyField(allControls[i]) === 'name') nameIndices.push(i);
    }
    if (nameIndices.length >= 2) {
      const seqGroups = [];
      for (let g = 0; g < nameIndices.length; g++) {
        const start = nameIndices[g];
        const end = g + 1 < nameIndices.length ? nameIndices[g + 1] : allControls.length;
        seqGroups.push(allControls.slice(start, end));
      }
      return seqGroups;
    }

    return [allControls];
  }

  function isControlGroupEmpty(controls) {
    for (const inp of controls) {
      const key = classifyField(inp);
      if (key === 'name' || key === 'idNumber') {
        if (String(inp.value || '').trim().length > 0) return false;
      }
    }
    return true;
  }

  async function fillDevoteeIntoControls(controls, devotee) {
    const map = {
      name: devotee.name,
      fatherName: devotee.fatherName,
      dob: devotee.dob,
      age: devotee.age,
      gender: devotee.gender,
      relation: devotee.relation,
      idType: devotee.idType,
      idNumber: devotee.idNumber,
      photoFile: devotee.photo,
      idScanFile: devotee.idScan,
    };

    const fieldRank = (el) => {
      const k = classifyField(el);
      if (k === 'photoFile') return 0;
      if (k === 'idType') return 1;
      if (k === 'idNumber') return 3;
      return 2;
    };
    const ordered = [...controls].sort((a, b) => fieldRank(a) - fieldRank(b));

    let count = 0;
    let uploadedPhotos = 0;
    const filledRadioNames = new Set();

    for (const el of ordered) {
      const key = classifyField(el);
      if (!key || !(key in map) || !map[key]) continue;
      if (el.type === 'radio' && el.name && filledRadioNames.has(el.name)) continue;

      if ((key === 'idType' || key === 'relation') && el.tagName === 'SELECT') {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && matchSelectOption(el, map[key], key) === null) {
          await sleep(50);
        }
      }

      const ok = await setControlValue(el, map[key], key);
      if (ok) {
        count++;
        if (key === 'photoFile') uploadedPhotos++;
        if (el.type === 'radio' && el.name) filledRadioNames.add(el.name);
        if (key === 'idType' && !document.querySelector('app-root, [ng-version]')) await sleep(30);
      }
    }
    return { count, uploadedPhotos };
  }

  async function fillContactDetails(contact, mobileOnly = false) {
    if (!contact) return 0;
    const map = mobileOnly
      ? { mobile: contact.mobile }
      : {
          mobile: contact.mobile,
          email: contact.email,
          address: contact.address,
          city: contact.city,
          state: contact.state,
          pincode: contact.pincode,
          country: contact.country,
          gotra: contact.gotra,
        };

    const controls = queryAllInteractiveControls(document.body);
    let count = 0;
    let countryChanged = false;
    let stateChanged = false;
    const deferredStateSelects = [];
    const deferredCitySelects = [];

    const priority = { country: 1, state: 2, mobile: 3, email: 4, gotra: 5, address: 6, pincode: 7, city: 8 };
    const ordered = [...controls].sort((a, b) => (priority[classifyField(a)] || 99) - (priority[classifyField(b)] || 99));

    for (const el of ordered) {
      const key = classifyField(el);
      if (!key || !(key in map) || !map[key]) continue;

      if (key === 'country' && el.tagName === 'SELECT') {
        const deadline = Date.now() + 1000;
        while (Date.now() < deadline && matchSelectOption(el, map.country, 'country') === null) {
          await sleep(100);
        }
        if (await setControlValue(el, map.country, 'country')) {
          count++;
          countryChanged = true;
        }
        continue;
      }

      if (key === 'state' && el.tagName === 'SELECT') {
        if (countryChanged || matchSelectOption(el, map.state, 'state') === null) {
          deferredStateSelects.push(el);
          continue;
        }
      }

      if (key === 'city' && el.tagName === 'SELECT' && (stateChanged || deferredStateSelects.length > 0)) {
        deferredCitySelects.push(el);
        continue;
      }

      const ok = await setControlValue(el, map[key], key);
      if (ok) {
        count++;
        if (key === 'state') stateChanged = true;
      }
    }

    for (const stateEl of deferredStateSelects) {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        if (matchSelectOption(stateEl, map.state, 'state') !== null) break;
        await sleep(120);
      }
      if (await setControlValue(stateEl, map.state, 'state')) {
        count++;
        stateChanged = true;
      }
    }

    for (const cityEl of deferredCitySelects) {
      const deadline = Date.now() + 1200;
      while (Date.now() < deadline) {
        if (matchSelectOption(cityEl, map.city, 'city') !== null) break;
        await sleep(120);
      }
      if (await setControlValue(cityEl, map.city, 'city')) {
        count++;
      }
    }

    return count;
  }

  async function setNumberOfPersonsOnPage(personCount) {
    const count = Math.min(6, Math.max(1, parseInt(personCount, 10) || 1));
    const controls = queryAllInteractiveControls(document.body);
    let targetEl = null;

    for (const el of controls) {
      if (el.type === 'file' || el.type === 'radio' || el.type === 'checkbox') continue;
      const attrs = getFieldAttrSignature(el);
      const label = getFieldLabelText(el);
      const combined = `${attrs} ${label}`;
      if (FORBIDDEN_PATTERN.test(combined)) continue;
      if (
        /no_?of_?persons|number_?of_?persons|person.?count|total.?persons|visitors?.?count|noOfPersons|\btickets\b/i.test(attrs) ||
        /number\s*of\s*persons|no\.?\s*of\s*persons|total\s*persons|number\s*of\s*devotees|select\s*persons/i.test(label)
      ) {
        targetEl = el;
        break;
      }
    }
    if (!targetEl) return false;

    let effectiveCount = count;
    if (targetEl.tagName === 'SELECT') {
      const numericOpts = Array.from(targetEl.options)
        .map((o) => parseInt(o.text.trim(), 10))
        .filter((n) => !isNaN(n) && n > 0);
      if (numericOpts.length > 0) {
        const portalMax = Math.max(...numericOpts);
        effectiveCount = Math.min(effectiveCount, portalMax);
      }
    }

    const ok = await setControlValue(targetEl, String(effectiveCount), 'persons');
    if (ok) {
      const deadline = Date.now() + 450;
      while (Date.now() < deadline) {
        if (detectDevoteeControlGroups().length >= effectiveCount) break;
        await sleep(20);
      }
    }
    return ok ? effectiveCount : false;
  }

  async function selectAvailableSlotCardOnPage(preferredSlot, allowFirstFallback = false) {
    const targetNorm = cleanText(preferredSlot).toLowerCase().replace(/^slot\s+/i, '');
    if (!targetNorm && !allowFirstFallback) return null;

    const isBookableCard = (el) => {
      if (!isVisible(el)) return false;
      if (el.classList.contains('disabled') || el.hasAttribute('disabled')) return false;
      const txt = cleanText(el.textContent);
      if (txt.length < 15 || txt.length > 260) return false;
      const lower = txt.toLowerCase();
      if (!lower.includes('available')) return false;
      return !/\b0\s*available\b|\bnot\s*available\b|inactive|sold\s*out|unavailable/i.test(lower);
    };

    const directSlotCards = Array.from(document.querySelectorAll('.slot-card')).filter(isBookableCard);
    let leafAll = directSlotCards;
    if (leafAll.length === 0) {
      const availableCards = Array.from(
        document.querySelectorAll('button, [role="button"], .card, div, li')
      ).filter(isBookableCard);
      leafAll = availableCards.filter((el) => !availableCards.some((other) => other !== el && el.contains(other)));
    }
    if (leafAll.length === 0) return null;

    let chosen = targetNorm
      ? leafAll.find((el) => cleanText(el.textContent).toLowerCase().includes(targetNorm))
      : null;
    if (!chosen && allowFirstFallback) {
      chosen = leafAll[0];
    }
    if (!chosen) return null;

    try {
      // 'instant' (vs 'smooth'): CDP needs settled scroll coords. Smooth scroll is
      // still animating 50ms later -> getBoundingClientRect returns stale coords.
      chosen.scrollIntoView({ behavior: 'instant', block: 'center' });
      const trusted = await trustedClickEl(chosen);
      if (!trusted) chosen.click(); // fallback if CDP unavailable / DevTools attached
      highlightElement(chosen);
      await sleep(160);
      return preferredSlot || cleanText(chosen.textContent).slice(0, 40);
    } catch (_) {
      return null;
    }
  }

  function showPageToast(text) {
    try {
      const existing = document.getElementById('mahakal-autofill-toast');
      if (existing) existing.remove();
      const div = document.createElement('div');
      div.id = 'mahakal-autofill-toast';
      div.textContent = `🔱 Mahakal Autofill: ${text}`;
      Object.assign(div.style, {
        position: 'fixed',
        bottom: '18px',
        right: '18px',
        zIndex: '2147483647',
        background: '#461016',
        color: '#fef3c7',
        border: '1.5px solid #f59e0b',
        borderRadius: '10px',
        padding: '10px 14px',
        fontSize: '13px',
        fontWeight: '700',
        fontFamily: 'system-ui, sans-serif',
        boxShadow: '0 10px 30px rgba(0,0,0,0.3)',
      });
      document.body.appendChild(div);
      setTimeout(() => div.remove(), 5500);
    } catch (_) {}
  }

  async function waitForUploadsAndClickContinue(timeoutMs = 15000, expectedPhotoCount = 0) {
    await sleep(expectedPhotoCount > 0 ? 80 : 40);

    const deadline = Date.now() + timeoutMs;
    const findContinueBtn = () =>
      Array.from(
        document.querySelectorAll('button[type="submit"][name="send"], form button[type="submit"], button.btn-primary, button.btn-continue')
      ).find((b) => {
        if (!isVisible(b)) return false;
        const txt = cleanText(b.textContent).toLowerCase();
        return txt === 'continue' || txt.includes('continue');
      });

    const areAllPhotosReady = () => {
      const previewImgs = Array.from(document.querySelectorAll('.visitor_row .preview img')).filter(isVisible);
      if (expectedPhotoCount > 0 && previewImgs.length < expectedPhotoCount) return false;
      return previewImgs.every((img) => {
        const src = String(img.getAttribute('src') || img.src || '').trim();
        return src.length > 0 && !src.startsWith('data:');
      });
    };

    const areRequiredSelectsFilled = () => {
      const selects = Array.from(
        document.querySelectorAll('.visitor_row select[formcontrolname="relationship_id"], .visitor_row select[formcontrolname="id_proof_type_id"], .visitor_row select[formcontrolname="gender"]')
      ).filter(isVisible);
      return selects.every((sel) => {
        const val = String(sel.value || '').trim();
        const txt = cleanText(sel.selectedOptions?.[0]?.textContent || '').toLowerCase();
        if (!val || val === '0' || /^0:\s*0$/.test(val) || /^0:\s*['"]?['"]?$/.test(val)) return false;
        if (/^select\b|--/i.test(txt)) return false;
        return true;
      });
    };

    const detectQuotaDropBanner = () => {
      if (document.querySelector('form')) return '';
      for (const el of document.querySelectorAll('.alert-danger, .global-alert.alert-error')) {
        if (!isVisible(el)) continue;
        const t = cleanText(el.textContent);
        if (/quota\s+not\s+available|slots\s+are\s+full|not\s+available/i.test(t)) return t;
      }
      return '';
    };

    while (Date.now() < deadline) {
      const quotaDrop = detectQuotaDropBanner();
      if (quotaDrop) {
        return { clicked: false, reason: `Portal quota check failed: "${quotaDrop}" — try fewer devotees.` };
      }

      const loaderActive = Boolean(document.querySelector('.global-loader-overlay'));
      const allImagesUploaded = areAllPhotosReady();
      const selectsOk = areRequiredSelectsFilled();
      const submitBtn = findContinueBtn();

      if (!loaderActive && allImagesUploaded && selectsOk && submitBtn && !submitBtn.disabled) {
        submitBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
        await sleep(30);
        const freshBtn = findContinueBtn();
        if (!document.querySelector('.global-loader-overlay') && areAllPhotosReady() && areRequiredSelectsFilled() && freshBtn && !freshBtn.disabled) {
          // ─── CDP trusted click (isTrusted=true), fallback to synthetic ───
          const trusted = await trustedClickEl(freshBtn);
          if (!trusted) freshBtn.click();
          // ─────────────────────────────────────────────────────────────────
          return { clicked: true };
        }
      }
      await sleep(50);
    }

    const finalBtn = findContinueBtn();
    if (!document.querySelector('.global-loader-overlay') && areAllPhotosReady() && areRequiredSelectsFilled() && finalBtn && !finalBtn.disabled) {
      // ─── CDP trusted click (isTrusted=true), fallback to synthetic ───
      const trusted = await trustedClickEl(finalBtn);
      if (!trusted) finalBtn.click();
      // ─────────────────────────────────────────────────────────────────
      return { clicked: true };
    }

    return {
      clicked: false,
      reason: expectedPhotoCount > 0 && !areAllPhotosReady()
        ? 'Photo upload did not complete in time — verify previews & click Continue manually.'
        : !areRequiredSelectsFilled()
          ? 'A required dropdown (Relation / ID Proof Type / Gender) is still unselected — verify & click Continue.'
          : 'Continue button stayed disabled — verify required fields & click Continue manually.',
    };
  }

  function inspectCurrentPage() {
    const controls = queryAllInteractiveControls(document.body);
    const groups = detectDevoteeControlGroups();
    const fields = controls.slice(0, 60).map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.type || el.getAttribute('role') || '',
      id: el.id || '',
      name: el.name || '',
      label: getFieldLabelText(el).slice(0, 60),
      detectedAs: classifyField(el) || 'unmapped',
    }));
    return {
      url: location.href,
      title: document.title,
      totalFields: controls.length,
      detectedRows: groups.length,
      fields,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      // Fill runs hold the debugger session open for their whole duration.
      const holdsSession =
        msg?.action === 'FILL_BOOKING_FORM' ||
        msg?.action === 'FILL_SINGLE_DEVOTEE' ||
        msg?.action === 'FILL_CONTACT_ONLY' ||
        msg?.action === 'FILL_MOBILE_ONLY';
      const sessionHeld = holdsSession ? await beginTrustedSession() : false;
      try {
        if (!msg || !msg.action) {
          return sendResponse({ ok: false, error: 'Unknown action.' });
        }

        if (msg.action === 'INSPECT_PAGE') {
          return sendResponse({ ok: true, report: inspectCurrentPage() });
        }

        if (msg.action === 'FILL_MOBILE_ONLY') {
          const filledCount = await fillContactDetails(msg.contact, true);
          if (filledCount === 0) {
            return sendResponse({ ok: false, error: 'No mobile number input found on this screen.' });
          }
          showPageToast('Mobile number filled. Request & enter OTP manually.');
          return sendResponse({
            ok: true,
            filledCount,
            summary: 'Mobile number filled. Complete OTP manually.',
          });
        }

        if (msg.action === 'FILL_CONTACT_ONLY') {
          const filledCount = await fillContactDetails(msg.contact, false);
          if (filledCount === 0) {
            return sendResponse({ ok: false, error: 'No contact/address fields detected on this page.' });
          }
          showPageToast(`Filled ${filledCount} contact/address field(s).`);
          return sendResponse({
            ok: true,
            filledCount,
            summary: `Filled ${filledCount} contact/address field(s).`,
          });
        }

        if (msg.action === 'FILL_SINGLE_DEVOTEE') {
          const groups = detectDevoteeControlGroups();
          const target = groups.find(isControlGroupEmpty) || groups[0];
          const devRes = await fillDevoteeIntoControls(target, msg.devotee);
          const contactFilled = await fillContactDetails(msg.contact, false);
          const total = devRes.count + contactFilled;
          if (total === 0) {
            return sendResponse({ ok: false, error: 'No matching devotee form fields found on this page.' });
          }
          showPageToast(`Filled ${msg.devotee.name} (${total} fields). Complete OTP/CAPTCHA manually.`);
          return sendResponse({
            ok: true,
            filledCount: total,
            summary: `Filled ${msg.devotee.name} (${total} fields). Verify details & complete OTP/CAPTCHA.`,
          });
        }

        if (msg.action === 'FILL_BOOKING_FORM') {
          const devotees = Array.isArray(msg.devotees) ? msg.devotees : [];
          const personCount = msg.personCount || devotees.length || 1;

          const personsSet = await setNumberOfPersonsOnPage(personCount);

          if (!document.querySelector('form')) {
            for (const el of document.querySelectorAll('.alert-danger, .global-alert.alert-error')) {
              if (!isVisible(el)) continue;
              const t = cleanText(el.textContent);
              if (/quota\s+not\s+available|slots\s+are\s+full|not\s+available/i.test(t)) {
                const msgText = `Portal quota check failed: "${t}" — try fewer devotees.`;
                showPageToast(msgText);
                return sendResponse({ ok: false, personsSet, error: msgText });
              }
            }
          }

          const isSheeghraSlotScreen =
            msg.bookingMode === 'sheeghra_darshan' || /slot-booking/i.test(location.pathname);
          const selectedSlot = isSheeghraSlotScreen
            ? await selectAvailableSlotCardOnPage(msg.preferredSlot || '', msg.bookingMode === 'sheeghra_darshan')
            : null;

          const groups = detectDevoteeControlGroups();
          let filledCount = 0;
          let filledDevotees = 0;
          let expectedPhotoCount = 0;

          const countToFill = Math.min(devotees.length, groups.length);
          const hasCombobox = groups.slice(0, countToFill).some((g) => g.some(isCustomCombobox));

          if (hasCombobox) {
            for (let i = 0; i < countToFill; i++) {
              const res = await fillDevoteeIntoControls(groups[i], devotees[i]);
              if (res.count > 0) {
                filledCount += res.count;
                filledDevotees++;
                expectedPhotoCount += res.uploadedPhotos;
              }
            }
          } else {
            const results = await Promise.all(
              Array.from({ length: countToFill }, (_, i) => fillDevoteeIntoControls(groups[i], devotees[i]))
            );
            for (const res of results) {
              if (res.count > 0) {
                filledCount += res.count;
                filledDevotees++;
                expectedPhotoCount += res.uploadedPhotos;
              }
            }
          }

          const contactFilled = await fillContactDetails(msg.contact, false);
          filledCount += contactFilled;

          const preParts = [];
          if (personsSet) preParts.push(`Persons=${typeof personsSet === 'number' ? personsSet : personCount}`);
          if (selectedSlot) preParts.push(`Slot ${selectedSlot}`);

          if (filledCount === 0 && preParts.length === 0) {
            const isDharmshalaStep1 = msg.bookingMode === 'dharmshala' || /dharmshala-slot-booking/i.test(location.pathname);
            return sendResponse({
              ok: false,
              error: isDharmshalaStep1
                ? 'On Dharmshala Step 1: pick Check-in/Check-out dates on the calendar, select a room card below & click Continue — then click Fill on the guest details page.'
                : 'No slot or booking fields found yet. Open the Sheeghra Darshan / Bhasma Aarti booking page and try again.',
            });
          }

          if (filledCount === 0 && preParts.length > 0) {
            let continueResult = null;
            if (msg.autoContinue) {
              continueResult = await waitForUploadsAndClickContinue(4500, 0);
            }
            const slotSummary = continueResult?.clicked
              ? `Set ${preParts.join(' & ')} → Clicked Continue!`
              : `Set ${preParts.join(' & ')}! Proceed to the devotee details step, then click Fill again.`;
            showPageToast(slotSummary);
            return sendResponse({
              ok: true,
              personsSet,
              selectedSlot,
              filledCount: 0,
              filledDevotees: 0,
              continueClicked: Boolean(continueResult?.clicked),
              summary: slotSummary,
            });
          }

          const prefix = preParts.length > 0 ? `${preParts.join(' + ')} → ` : '';
          const skipped = devotees.length - countToFill;
          const hasExtraBedBtn = Boolean(document.querySelector('button.extra-bed-btn:not([disabled])'));
          const skippedNote = skipped > 0
            ? (hasExtraBedBtn
              ? ` (${skipped} skipped — click + Extra Bed for 1 more guest if needed)`
              : ` (${skipped} skipped — add more rows on the portal first)`)
            : '';

          let continueResult = null;
          if (msg.autoContinue && filledCount > 0) {
            showPageToast(`${prefix}Filled ${filledDevotees} devotee(s) — waiting for photo uploads to click Continue...`);
            const uploadTimeoutMs = expectedPhotoCount > 1 ? 30000 : expectedPhotoCount === 1 ? 20000 : 15000;
            continueResult = await waitForUploadsAndClickContinue(uploadTimeoutMs, expectedPhotoCount);
          }
          const continueNote = continueResult
            ? (continueResult.clicked ? ' → Clicked Continue!' : ` (${continueResult.reason})`)
            : ' Verify & click Continue.';

          const summary = `${prefix}Filled ${filledDevotees} devotee(s) + ${contactFilled} contact field(s)${skippedNote}.${continueNote}`;
          showPageToast(summary);
          return sendResponse({
            ok: true,
            personsSet,
            selectedSlot,
            filledCount,
            filledDevotees,
            continueClicked: Boolean(continueResult?.clicked),
            summary,
          });
        }

        sendResponse({ ok: false, error: `Unsupported action: ${msg.action}` });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Autofill encountered an error.' });
      } finally {
        if (sessionHeld) endTrustedSession();
      }
    })();
    return true;
  });
})();