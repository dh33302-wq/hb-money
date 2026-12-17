// HB뱅크 고정 셸 + 부분 DOM 갱신(morphdom 계약 구현) + 포인터/포커스/선택/IME 보존 (BUILD 36 · Phase 2)
// - 5개 고정 셸: #robar-host, #toast-host, #modal-host, #nav, #app (호스트 자체는 절대 교체하지 않음)
// - getNodeKey: id || data-key 기반 안정 노드 재사용
// - onBeforeNodeDiscarded: pointerdown 타깃 및 조상·포커스 입력창·IME 조합 요소 삭제/이동 차단 + 종료 시 지연 갱신 재개
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

  function getNodeKey(node) {
    if (!node || node.nodeType !== 1) return undefined;
    if (node.id) return 'id:' + node.id;
    const dk = node.getAttribute && node.getAttribute('data-key');
    if (dk) return 'dk:' + dk;
    return undefined;
  }

  function createDomPatcher(options) {
    const opts = options || {};
    const onDeferredFlush = typeof opts.onDeferredFlush === 'function' ? opts.onDeferredFlush : () => {};

    const _activePointers = new Map(); // pointerId -> target Element
    let _composingEl = null;
    let _deferredPending = false;
    let _deferredTimer = null;
    let _pressGuardTimer = null;
    let _bound = false;

    function isNodeOrAncestorOf(candidate, leaf) {
      if (!candidate || !leaf) return false;
      if (candidate === leaf) return true;
      try {
        return typeof candidate.contains === 'function' && candidate.contains(leaf);
      } catch (_) {
        return false;
      }
    }

    function isPressedOrAncestor(node) {
      if (!node || _activePointers.size === 0) return false;
      for (const target of _activePointers.values()) {
        if (isNodeOrAncestorOf(node, target)) return true;
      }
      return false;
    }

    function isFocusedFormOrAncestor(node) {
      if (!node || typeof document === 'undefined') return false;
      const ae = document.activeElement;
      if (!ae || ae === document.body || ae === document.documentElement) return false;
      const isForm = FORM_TAGS.has(ae.tagName) || Boolean(ae.isContentEditable);
      if (!isForm) return false;
      return isNodeOrAncestorOf(node, ae);
    }

    function isComposingOrAncestor(node) {
      if (!node || !_composingEl) return false;
      return isNodeOrAncestorOf(node, _composingEl);
    }

    function isProtectedFromDiscard(node) {
      return isPressedOrAncestor(node) || isFocusedFormOrAncestor(node) || isComposingOrAncestor(node);
    }

    function scheduleDeferredFlush() {
      if (_deferredTimer) return;
      _deferredTimer = setTimeout(() => {
        _deferredTimer = null;
        if (_deferredPending && _activePointers.size === 0 && !_composingEl) {
          _deferredPending = false;
          try { onDeferredFlush(); } catch (_) {}
        }
      }, 0);
    }

    function clearActivePointers(flush) {
      _activePointers.clear();
      if (_pressGuardTimer) {
        clearTimeout(_pressGuardTimer);
        _pressGuardTimer = null;
      }
      if (flush && _deferredPending) scheduleDeferredFlush();
    }

    function bindGlobalGuards() {
      if (_bound || typeof document === 'undefined') return;
      _bound = true;

      document.addEventListener('pointerdown', e => {
        if (!e || !e.target || typeof e.target.closest !== 'function') return;
        const hit = e.target.closest('#robar-host button, #topbar-host button, #app button, #app a, #app [role="button"], #app label, #app .row[data-i], #app .sr[data-sr], #app .planopt[data-planopt], #app .soonbar, #app .moodbar, #app .c[data-day], #nav a, #modal-host button');
        if (!hit || hit.disabled || hit.getAttribute('aria-disabled') === 'true') return;
        _activePointers.set(e.pointerId, hit);
        if (_pressGuardTimer) clearTimeout(_pressGuardTimer);
        _pressGuardTimer = setTimeout(() => clearActivePointers(true), 2500);
      }, true);

      const onPressEnd = e => {
        if (!e || !_activePointers.has(e.pointerId)) return;
        _activePointers.delete(e.pointerId);
        if (_activePointers.size === 0) {
          if (_pressGuardTimer) {
            clearTimeout(_pressGuardTimer);
            _pressGuardTimer = null;
          }
          if (_deferredPending) scheduleDeferredFlush();
        }
      };
      document.addEventListener('pointerup', onPressEnd, true);
      document.addEventListener('pointercancel', onPressEnd, true);

      document.addEventListener('compositionstart', e => {
        if (e && e.target && e.target.nodeType === 1) {
          _composingEl = e.target;
        }
      }, true);
      document.addEventListener('compositionend', e => {
        if (_composingEl && (!e || !e.target || e.target === _composingEl)) {
          _composingEl = null;
          if (_deferredPending) scheduleDeferredFlush();
        }
      }, true);

      document.addEventListener('focusout', e => {
        const t = e && e.target;
        if (t && t.nodeType === 1 && (FORM_TAGS.has(t.tagName) || Boolean(t.isContentEditable))) {
          if (_deferredPending) scheduleDeferredFlush();
        }
      }, true);

      if (typeof global.addEventListener === 'function') {
        global.addEventListener('blur', () => clearActivePointers(true));
      }
    }

    function syncAttributes(fromEl, toEl, preserveInputVal) {
      const toAttrs = toEl.attributes;
      const fromAttrs = fromEl.attributes;
      // 1) 추가/갱신
      for (let i = 0; i < toAttrs.length; i++) {
        const attr = toAttrs[i];
        const name = attr.name;
        if (preserveInputVal && (name === 'value' || name === 'checked' || name === 'selected')) {
          continue;
        }
        if (fromEl.getAttribute(name) !== attr.value) {
          fromEl.setAttribute(name, attr.value);
        }
      }
      // 2) 제거
      for (let i = fromAttrs.length - 1; i >= 0; i--) {
        const name = fromAttrs[i].name;
        if (preserveInputVal && (name === 'value' || name === 'checked' || name === 'selected')) {
          continue;
        }
        if (!toEl.hasAttribute(name)) {
          fromEl.removeAttribute(name);
        }
      }
      // 3) 폼 요소 프로퍼티 동기화 (포커스/IME 중인 요소는 값·선택영역 보존)
      if (!preserveInputVal && FORM_TAGS.has(fromEl.tagName)) {
        if (fromEl.tagName === 'INPUT') {
          if (fromEl.type === 'checkbox' || fromEl.type === 'radio') {
            const nextChecked = toEl.hasAttribute('checked');
            if (fromEl.checked !== nextChecked) fromEl.checked = nextChecked;
          } else {
            const nextVal = toEl.getAttribute('value');
            const normVal = nextVal === null ? '' : nextVal;
            if (fromEl.value !== normVal) fromEl.value = normVal;
          }
        } else if (fromEl.tagName === 'TEXTAREA') {
          if (fromEl.value !== toEl.value) fromEl.value = toEl.value;
        } else if (fromEl.tagName === 'SELECT') {
          if (fromEl.value !== toEl.value) fromEl.value = toEl.value;
        }
      }
    }

    function canReuseNode(fromNode, toNode) {
      if (!fromNode || !toNode) return false;
      if (fromNode.nodeType !== toNode.nodeType) return false;
      if (fromNode.nodeType === 1) {
        if (fromNode.tagName !== toNode.tagName) return false;
        if (fromNode.namespaceURI !== toNode.namespaceURI) return false;
        const fk = getNodeKey(fromNode);
        const tk = getNodeKey(toNode);
        if (fk !== undefined || tk !== undefined) return fk === tk;
        return true;
      }
      return true;
    }

    function morphNode(fromEl, toEl) {
      if (fromEl.nodeType === 3 || fromEl.nodeType === 8) {
        if (fromEl.nodeValue !== toEl.nodeValue) {
          fromEl.nodeValue = toEl.nodeValue;
        }
        return fromEl;
      }
      if (fromEl.nodeType !== 1 || toEl.nodeType !== 1) return fromEl;

      // IME 조합 중인 입력창은 속성·값·자식 갱신을 보류
      if (_composingEl === fromEl) {
        _deferredPending = true;
        return fromEl;
      }

      const isFocusedInput = typeof document !== 'undefined' &&
        document.activeElement === fromEl &&
        (FORM_TAGS.has(fromEl.tagName) || Boolean(fromEl.isContentEditable));

      // SVG 요소는 내부 구조가 동일하면 유지, 다르면 속성+innerHTML 갱신 (외부 호스트 노드는 유지)
      if (fromEl.namespaceURI === SVG_NS && fromEl.tagName.toLowerCase() === 'svg') {
        if (fromEl.outerHTML !== toEl.outerHTML) {
          syncAttributes(fromEl, toEl, false);
          fromEl.innerHTML = toEl.innerHTML;
        }
        return fromEl;
      }

      // 포커스된 input/textarea의 선택영역 보존
      let savedSelStart = null;
      let savedSelEnd = null;
      let savedSelDir = null;
      if (isFocusedInput && (fromEl.tagName === 'INPUT' || fromEl.tagName === 'TEXTAREA')) {
        try {
          savedSelStart = fromEl.selectionStart;
          savedSelEnd = fromEl.selectionEnd;
          savedSelDir = fromEl.selectionDirection;
        } catch (_) {}
      }

      syncAttributes(fromEl, toEl, isFocusedInput);

      if (isFocusedInput && FORM_TAGS.has(fromEl.tagName)) {
        // 포커스 보호로 건너뛴 값/옵션 변경이 있으면 blur(focusout) 시 지연 수렴하도록 예약한다.
        const toVal = fromEl.tagName === 'INPUT'
          ? ((fromEl.type === 'checkbox' || fromEl.type === 'radio') ? String(toEl.hasAttribute('checked')) : (toEl.getAttribute('value') || ''))
          : (toEl.value || '');
        const fromVal = (fromEl.tagName === 'INPUT' && (fromEl.type === 'checkbox' || fromEl.type === 'radio'))
          ? String(fromEl.checked)
          : (fromEl.value || '');
        if (fromVal !== toVal || (fromEl.tagName === 'SELECT' && fromEl.innerHTML !== toEl.innerHTML)) {
          _deferredPending = true;
        }
      } else {
        morphChildrenList(fromEl, toEl);
      }

      if (isFocusedInput && savedSelStart !== null && savedSelEnd !== null) {
        try {
          if (fromEl.selectionStart !== savedSelStart || fromEl.selectionEnd !== savedSelEnd) {
            fromEl.setSelectionRange(savedSelStart, savedSelEnd, savedSelDir || undefined);
          }
        } catch (_) {}
      }
      return fromEl;
    }

    function morphChildrenList(parent, targetParent) {
      const targetChildren = Array.from(targetParent.childNodes);
      // 기존 keyed 노드 맵 생성
      const keyedMap = new Map();
      for (let i = 0; i < parent.childNodes.length; i++) {
        const ch = parent.childNodes[i];
        const k = getNodeKey(ch);
        if (k !== undefined && !keyedMap.has(k)) {
          keyedMap.set(k, ch);
        }
      }

      let curFrom = parent.firstChild;

      for (let i = 0; i < targetChildren.length; i++) {
        const toNode = targetChildren[i];
        const toKey = getNodeKey(toNode);
        let matched = null;

        if (toKey !== undefined && keyedMap.has(toKey) && canReuseNode(keyedMap.get(toKey), toNode)) {
          matched = keyedMap.get(toKey);
          keyedMap.delete(toKey);
          if (matched === curFrom) {
            morphNode(matched, toNode);
            curFrom = matched.nextSibling;
          } else {
            // 보호 중인 노드는 DOM 이동(detach/reattach)하지 않고 제자리에서 패치
            if (isProtectedFromDiscard(matched)) {
              morphNode(matched, toNode);
              _deferredPending = true;
            } else {
              parent.insertBefore(matched, curFrom);
              morphNode(matched, toNode);
            }
          }
          continue;
        }

        // 현재 curFrom이 보호 대상이거나 다른 키를 가진 노드면 건너뛰고 새 노드 삽입
        while (curFrom) {
          const curKey = getNodeKey(curFrom);
          if (toKey === undefined && curKey === undefined && canReuseNode(curFrom, toNode)) {
            matched = curFrom;
            curFrom = curFrom.nextSibling;
            morphNode(matched, toNode);
            break;
          }
          // curFrom이 뒤에서 쓰일 키라면 제거하지 말고 건너뜀
          if (curKey !== undefined && keyedMap.has(curKey)) {
            break;
          }
          // 보호 대상 노드면 onBeforeNodeDiscarded = false (삭제 차단 + 지연 갱신 예약)
          if (isProtectedFromDiscard(curFrom)) {
            _deferredPending = true;
            curFrom = curFrom.nextSibling;
            continue;
          }
          const toRemove = curFrom;
          curFrom = curFrom.nextSibling;
          parent.removeChild(toRemove);
        }

        if (!matched) {
          const imported = toNode.cloneNode(true);
          parent.insertBefore(imported, curFrom);
        }
      }

      // 남은 잉여 노드 정리 (보호 대상이면 onBeforeNodeDiscarded = false로 유지하고 지연 갱신 예약)
      while (curFrom) {
        const next = curFrom.nextSibling;
        if (isProtectedFromDiscard(curFrom)) {
          _deferredPending = true;
        } else {
          parent.removeChild(curFrom);
        }
        curFrom = next;
      }
    }

    function patchHtml(hostEl, htmlString) {
      if (!hostEl) return false;
      const tpl = document.createElement('template');
      tpl.innerHTML = String(htmlString || '');
      morphChildrenList(hostEl, tpl.content);
      return true;
    }

    function patchToast(toastHostEl, message) {
      if (!toastHostEl) return;
      const msg = String(message || '').trim();
      if (!msg) {
        if (toastHostEl.firstChild) toastHostEl.textContent = '';
        toastHostEl.hidden = true;
        return;
      }
      toastHostEl.hidden = false;
      let el = toastHostEl.querySelector('.toast');
      if (!el) {
        el = document.createElement('div');
        el.className = 'toast';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        toastHostEl.replaceChildren(el);
      }
      if (el.textContent !== msg) el.textContent = msg;
    }

    return {
      getNodeKey,
      bindGlobalGuards,
      patchHtml,
      patchToast,
      isProtectedFromDiscard,
      hasActivePointers() { return _activePointers.size > 0; },
      isComposing() { return Boolean(_composingEl); },
      isDeferredPending() { return _deferredPending; },
      markDeferred() { _deferredPending = true; },
      clearActivePointers
    };
  }

  const HBDom = {
    getNodeKey,
    createDomPatcher
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = HBDom;
  }
  global.HBDom = HBDom;
})(typeof globalThis !== 'undefined' ? globalThis : window);
