import { useEffect, useState } from "react";

import { isPublicStore } from "@/lib/api";

export function usePublicStore(): boolean {
  const [publicStore, setPublicStore] = useState(false);
  useEffect(() => {
    let cancelled = false;
    isPublicStore().then((value) => {
      if (!cancelled) setPublicStore(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return publicStore;
}
