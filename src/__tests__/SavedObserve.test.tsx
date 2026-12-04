import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SavedNavLink from '../components/SavedNavLink';
import { SavedRentsProvider } from '../hooks/SavedRentsContext';
import Saved from '../pages/Saved';

// Realtime stays silent unless a test calls push(), so the nav otherwise only
// learns a newer rent from a read someone else made.
const db: Record<string, any> = {};
const row = (id: string, rent: number) => ({
  id, title: `Listing ${id}`, rent, neighborhood: 'Fremont', points: 1, username: 'x', created_at: '2026-09-01T00:00:00Z',
});

// Every .in() call is recorded with what the db held when it was issued (a
// read sees the data at request time); `hold` parks responses until released.
type Call = { ids: string[]; release: () => void };
const calls: Call[] = [];
let hold = false;
let handler: ((p: any) => void) | null = null;
const push = (r: any) => act(() => { handler?.({ new: r }); });

vi.mock('../lib/supabase', () => ({
  supabase: {
    channel: () => {
      const api = {
        on: (_t: string, _f: any, h: (p: any) => void) => { handler = h; return api; },
        subscribe: () => ({}),
      };
      return api;
    },
    removeChannel: () => {},
    from: () => ({
      select: () => ({
        in: (_col: string, ids: string[]) => {
          const snapshot = { data: ids.filter((id) => db[id]).map((id) => ({ ...db[id] })), error: null };
          let release = () => {};
          const p = new Promise((resolve) => { release = () => resolve(snapshot); });
          calls.push({ ids: [...ids], release });
          if (!hold) release();
          return Object.assign(p, { order: () => p });
        },
      }),
    }),
  },
}));

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => { data.delete(k); },
    setItem: (k, v) => { data.set(k, String(v)); },
  };
}

// The nav is always mounted; the Saved page opens later, like navigating to it.
function App({ path = '/saved' }: { path?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <MemoryRouter initialEntries={[path]}>
      <SavedRentsProvider>
        <SavedNavLink />
        <button onClick={() => setOpen(true)}>open saved</button>
        {open && <Saved />}
      </SavedRentsProvider>
    </MemoryRouter>
  );
}

const navLink = () => screen.getByRole('link', { name: /^saved/ });
const openSaved = () => fireEvent.click(screen.getByText('open saved'));
const refocus = () => act(() => { document.dispatchEvent(new Event('visibilitychange')); });

describe("Saved page reads feed the nav badge", () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    calls.length = 0;
    hold = false;
    for (const k of Object.keys(db)) delete db[k];
    Object.assign(db, { a: row('a', 2000), b: row('b', 1500), e: row('e', 1200) });
    localStorage.setItem('nd_saved_listings', JSON.stringify(['a', 'b']));
    localStorage.setItem('nd_saved_rent_snapshots', JSON.stringify({ a: 2000, b: 1500 }));
  });

  it("counts a drop the Saved page loaded, without a nav refetch", async () => {
    render(<App />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(navLink()).toHaveTextContent(/^saved\s*$/);

    db.a.rent = 1800; // landlord cuts the rent; no Realtime push arrives
    openSaved();
    await screen.findByText('↓ $200 (-10%) since saved', { exact: false });
    expect(navLink()).toHaveTextContent('saved (1↓)');
    expect(calls.map((c) => c.ids)).toEqual([['a', 'b'], ['a', 'b']]);

    // [ok] on the page clears it in both places.
    fireEvent.click(screen.getByText('[ok]'));
    expect(navLink()).toHaveTextContent(/^saved\s*$/);
    expect(calls).toHaveLength(2);
  });

  it("keeps the nav's newer read over a page read issued before it", async () => {
    render(<App />);
    await waitFor(() => expect(calls).toHaveLength(1));

    hold = true;
    db.a.rent = 1800;
    openSaved(); // page read issued: sees 1800, parked
    db.a.rent = 2000; // landlord undoes the cut
    refocus(); // nav read issued after the page's: sees 2000
    calls[2].release();
    await waitFor(() => expect(navLink()).toHaveTextContent(/^saved\s*$/));
    await act(async () => { calls[1].release(); });
    await screen.findByText('Listing a');
    expect(navLink()).toHaveTextContent(/^saved\s*$/);
  });

  it("keeps the nav's newer read when the older page read lands first", async () => {
    render(<App />);
    await waitFor(() => expect(calls).toHaveLength(1));

    hold = true;
    db.a.rent = 1800;
    openSaved(); // page read issued: sees 1800
    db.a.rent = 2000;
    refocus(); // nav read issued later: sees 2000, still in flight
    await act(async () => { calls[1].release(); });
    await screen.findByText('Listing a');
    await act(async () => { calls[2].release(); });
    expect(navLink()).toHaveTextContent(/^saved\s*$/);
  });

  it("keeps a newer page read over a nav read still in flight", async () => {
    render(<App />);
    await waitFor(() => expect(calls).toHaveLength(1));

    hold = true;
    refocus(); // nav read issued: sees 2000, parked
    db.a.rent = 1800;
    openSaved(); // page read issued later: sees 1800
    await act(async () => { calls[2].release(); });
    await waitFor(() => expect(navLink()).toHaveTextContent('saved (1↓)'));
    // The nav's older response lands last and must not undo the page's read.
    await act(async () => { calls[1].release(); });
    expect(navLink()).toHaveTextContent('saved (1↓)');
  });

  it("keeps a Realtime push over an older page read landing mid-fetch", async () => {
    render(<App />);
    await waitFor(() => expect(calls).toHaveLength(1));

    hold = true;
    db.a.rent = 1800;
    openSaved(); // page read issued: sees 1800
    refocus(); // nav read issued: sees 1800
    db.a.rent = 2100;
    push(db.a); // the landlord raises it while both reads are in flight
    await act(async () => { calls[1].release(); });
    await screen.findByText('Listing a');
    await act(async () => { calls[2].release(); });
    // Only the push is newer than the nav's read, so 2100 (no drop) wins.
    expect(navLink()).toHaveTextContent(/^saved\s*$/);
  });

  it("ignores listings on a shared list the viewer hasn't saved", async () => {
    render(<App path="/saved?ids=a,e" />);
    await waitFor(() => expect(calls).toHaveLength(1));

    db.a.rent = 1800;
    db.e.rent = 900;
    localStorage.setItem('nd_saved_rent_snapshots', JSON.stringify({ a: 2000, b: 1500, e: 1200 }));
    openSaved();
    await screen.findByText('Listing e');
    // a is saved, so its newer rent counts; e is only on the shared list.
    await waitFor(() => expect(navLink()).toHaveTextContent('saved (1↓)'));
  });

  it("does nothing without a provider", async () => {
    db.a.rent = 1800;
    render(<MemoryRouter initialEntries={['/saved']}><Saved /></MemoryRouter>);
    expect(await screen.findByText('↓ $200 (-10%) since saved', { exact: false })).toBeInTheDocument();
  });
});
