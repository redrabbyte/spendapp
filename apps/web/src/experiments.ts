/**
 * Features that are built but not offered.
 *
 * Off for everybody. The code stays, tested, so turning one on is a one-line
 * change here rather than a revival — and a device can opt in on its own, by
 * setting the localStorage key below to `on`, which is how the end-to-end
 * specs keep exercising a feature nobody is shown.
 */
const KEY = 'experiments';

function optedIn(name: string): boolean {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    return stored[name] === 'on';
  } catch {
    return false; // storage blocked or garbled: the default, which is off
  }
}

/**
 * Filling the form from a till receipt's fiscal code (RKSV / TSE). Hidden: it
 * reads only Austrian and German receipts, and a total read wrong is money
 * booked wrong.
 */
export const receiptScanEnabled = (): boolean => optedIn('receiptScan');
