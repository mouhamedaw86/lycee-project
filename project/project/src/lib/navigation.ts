import { CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const slug = (label: string) => label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]+/g, '-');

// Page courante reliée à l'adresse (#/mes-cours) : le bouton « retour » du téléphone et l'actualisation fonctionnent.
export function useNavigation(labels: string[]) {
  const fromUrl = () => labels.find((l) => `#/${slug(l)}` === window.location.hash) ?? labels[0];
  const [nav, setNav] = useState(fromUrl);
  const current = useRef(nav);
  const scroll = useRef<Record<string, number>>({});
  const visited = useRef(new Set([nav]));

  const show = useCallback((label: string) => {
    scroll.current[current.current] = window.scrollY;
    current.current = label;
    visited.current.add(label);
    setNav(label);
  }, []);

  const go = (label: string) => {
    if (label === current.current) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    window.history.pushState(null, '', `#/${slug(label)}`);
    show(label);
  };

  useEffect(() => {
    window.history.scrollRestoration = 'manual';
    const onPop = () => show(fromUrl());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [show]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => { window.scrollTo({ top: scroll.current[nav] ?? 0, behavior: 'instant' }); }, [nav]);

  return { nav, go, visited: visited.current };
}

// Position de la pastille qui glisse sous l'onglet actif (menu latéral comme barre du bas).
export function useIndicator(...deps: unknown[]) {
  const navRef = useRef<HTMLElement>(null);
  const [box, setBox] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const el = navRef.current;
    if (!el) return;
    const measure = () => {
      const a = el.querySelector<HTMLElement>('.nav-item.active');
      if (a) setBox({ width: a.offsetWidth, height: a.offsetHeight, transform: `translate(${a.offsetLeft}px, ${a.offsetTop}px)` });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return { navRef, box };
}
