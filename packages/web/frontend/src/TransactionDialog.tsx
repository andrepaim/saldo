import { Component, useLayoutEffect, useRef, type ReactNode } from "react";

// Keep a problem in a single bank record local to its dialog. Close is always available.
class DetailBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed
      ? <p role="alert">Saldo couldn’t show this transaction. Close the details to return to the list.</p>
      : this.props.children;
  }
}

export function TransactionDialog({ children, label, onClose, className = "" }: {
  children: ReactNode; label: string; onClose: () => void; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  // showModal makes the rest of the page inert and restores focus on close. Wrap Tab at both ends
  // too, so keyboard navigation stays here even in a browser with a focusable address bar.
  return <dialog ref={ref} className="drawer-backdrop" aria-label={label} onCancel={onClose}
    onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={(event) => {
      if (event.key !== "Tab") return;
      const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled, textarea:enabled, a[href]");
      const first = controls[0], last = controls[controls.length - 1];
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }}>
    <div className={`drawer ${className}`}>
      <button type="button" className="drawer-close" onClick={onClose} aria-label="Close">×</button>
      <DetailBoundary>{children}</DetailBoundary>
    </div>
  </dialog>;
}
