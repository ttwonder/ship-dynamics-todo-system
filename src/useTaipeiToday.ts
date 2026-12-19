import { useEffect, useState } from 'react';
import { taipeiDateKey } from './taipeiTime';

/** Recheck the business day after sleep or a suspended tab, without polling. */
export function useTaipeiToday() {
  const [today, setToday] = useState(() => taipeiDateKey());
  useEffect(() => {
    let timer: number;
    const refresh = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      const day = taipeiDateKey(now);
      setToday(day);
      const midnight = Date.parse(`${day}T00:00:00+08:00`) + 86_400_000;
      timer = window.setTimeout(refresh, Math.max(1, midnight - now));
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
    };
  }, []);
  return today;
}
