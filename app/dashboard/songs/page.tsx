
"use client";

import {
  FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useRouter } from "next/navigation";

import {
  collection,
  doc,
  documentId,
  DocumentSnapshot,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  Timestamp,
} from "firebase/firestore";

import { onAuthStateChanged } from "firebase/auth";

import {
  Music2,
  Search,
  RefreshCw,
  Plus,
  Eye,
  Pencil,
  Trash2,
  MoreVertical,
  X,
  Check,
  AlertCircle,
  ExternalLink,
  ChevronDown,
  FolderOpen,
  CheckCircle2,
  Circle,
  ListMusic,
  Clock3,
  Copy,
  AlertTriangle,
} from "lucide-react";

import { auth, db } from "@/lib/firebase";

const SONGS_PAGE_SIZE = 50;

type Song = {
  id: string;
  title: string;
  lyrics: string;
  category: string;
  youtubeUrl: string;
  isFavorite?: boolean;
  isUserCreated?: boolean;
  uploaderId?: string;
   createdAt?: Timestamp | null;
  timestamp?: Timestamp | null;
  createdSequence?: number | null;
};

type Category = {
  id: string;
  name: string;
};

type DuplicateGroup = {
  key: string;
  title: string;
  songs: Song[];
};

type ModalType = "view" | "edit" | "add" | null;

type SearchType = "all" | "name" | "category" | "lyrics";

type SortOrder = "default" | "asc" | "desc";

// Duplicate matching is based on song title, ignoring capitalization,
// spaces, and punctuation. Lyrics are shown so the admin can compare
// versions before choosing which song to keep.
function normalizeDuplicateTitle(title: string) {
  return title
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}


/*
 * This normalization must match:
 * lib/utils/duplicate_normalizer.dart
 *
 * Do not change this independently from the Flutter normalizer.
 * The resulting SHA-256 fingerprint is used by the Flutter app
 * to check whether a song was previously deleted.
 */

const equivalentLetterGroups = [
  ["ሀ", "ሁ", "ሂ", "ሃ", "ሄ", "ህ", "ሆ"],
  ["ሐ", "ሑ", "ሒ", "ሓ", "ሔ", "ሕ", "ሖ"],
  ["ኀ", "ኁ", "ኂ", "ኃ", "ኄ", "ኅ", "ኆ"],

  ["ሰ", "ሱ", "ሲ", "ሳ", "ሴ", "ስ", "ሶ"],
  ["ሠ", "ሡ", "ሢ", "ሣ", "ሤ", "ሥ", "ሦ"],

  ["ጸ", "ጹ", "ጺ", "ጻ", "ጼ", "ጽ", "ጾ"],
  ["ፀ", "ፁ", "ፂ", "ፃ", "ፄ", "ፅ", "ፆ"],

  ["አ", "ኡ", "ኢ", "ኣ", "ኤ", "እ", "ኦ"],
  ["ዐ", "ዑ", "ዒ", "ዓ", "ዔ", "ዕ", "ዖ"],
];

const equivalentLetters = new Map<string, string>();

// Map equivalent Ethiopic character families to the same canonical family.
// This is important because mapping each family to itself would not
// produce matching fingerprints for equivalent spellings.
equivalentLetterGroups.forEach((group, groupIndex) => {
  const canonicalGroup =
    groupIndex <= 2
      ? equivalentLetterGroups[0]
      : groupIndex <= 4
        ? equivalentLetterGroups[3]
        : groupIndex <= 6
          ? equivalentLetterGroups[5]
          : equivalentLetterGroups[7];

  group.forEach((letter, index) => {
    equivalentLetters.set(letter, canonicalGroup[index]);
  });
});


function normalizeSongText(value: string) {
  const normalized = value.toLowerCase();
  let result = "";

  for (const character of normalized) {
    const codePoint = character.codePointAt(0)!;

    // Ignore Ethiopic combining marks.
    if (codePoint >= 0x135d && codePoint <= 0x135f) {
      continue;
    }

    // Ignore zero-width characters and the same variation
    // characters ignored by the Flutter normalizer.
    if (
      (codePoint >= 0x200b && codePoint <= 0x200d) ||
      codePoint === 0x2060 ||
      (codePoint >= 0xfe0e && codePoint <= 0xfe0f) ||
      codePoint === 0xfeff
    ) {
      continue;
    }

    // Apply the same Ethiopic letter equivalences as Flutter.
    const equivalent = equivalentLetters.get(character);

    if (equivalent) {
      result += equivalent;
      continue;
    }

    // Preserve Ethiopic letters.
    if (codePoint >= 0x1200 && codePoint <= 0x135a) {
      result += character;
      continue;
    }

    // Preserve Ethiopic numerals.
    if (codePoint >= 0x1369 && codePoint <= 0x137c) {
      result += character;
      continue;
    }

    // Preserve ASCII letters.
    if (
      (codePoint >= 0x61 && codePoint <= 0x7a) ||
      (codePoint >= 0x41 && codePoint <= 0x5a)
    ) {
      result += character;
      continue;
    }

    // Preserve ASCII digits.
    if (codePoint >= 0x30 && codePoint <= 0x39) {
      result += character;
      continue;
    }

    // Preserve whitespace temporarily.
    if (/\s/u.test(character)) {
      result += " ";
      continue;
    }

    // Convert punctuation and other symbols to spaces.
    result += " ";
  }

  return result.replace(/\s+/g, " ").trim();
}


function normalizedSongKey(title: string, lyrics: string) {
  return `${normalizeSongText(title)}|||${normalizeSongText(lyrics)}`;
}

async function createSongFingerprint(
  title: string,
  lyrics: string
) {
  const key = normalizedSongKey(title, lyrics);

  if (!key || key === "|||") {
    throw new Error("Cannot create a fingerprint for an empty song.");
  }

  if (!globalThis.crypto?.subtle) {
    throw new Error(
      "Secure fingerprint generation is unavailable. Please use HTTPS."
    );
  }

  const encoded = new TextEncoder().encode(key);
  const hashBuffer = await globalThis.crypto.subtle.digest(
    "SHA-256",
    encoded
  );

  return Array.from(new Uint8Array(hashBuffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export default function SongsPage() {
  const router = useRouter();

  const [songs, setSongs] = useState<Song[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [lastSongDoc, setLastSongDoc] =
  useState<DocumentSnapshot | null>(null);

  const searchLoadAttemptedRef = useRef(false);
  const [hasMoreSongs, setHasMoreSongs] = useState(true);

  const [loadingMoreSongs, setLoadingMoreSongs] =
  useState(false);

  const [allSongsLoaded, setAllSongsLoaded] = useState(false);

  const [loadingAllSongs, setLoadingAllSongs] = useState(false);
  // Duplicate review
  const [showDuplicates, setShowDuplicates] = useState(false);
  const [keepSongByGroup, setKeepSongByGroup] = useState<Record<string, string>>({});
  const [duplicateDeletingId, setDuplicateDeletingId] = useState("");
  const [duplicateSuccess, setDuplicateSuccess] = useState("");
  const [bulkDeletingDuplicates, setBulkDeletingDuplicates] =
  useState(false);

  // Search and filters
  const [search, setSearch] = useState("");
  const [searchType, setSearchType] =
    useState<SearchType>("all");
  const [categoryFilter, setCategoryFilter] =
    useState("all");

  // Alphabetical sorting
  const [sortOrder, setSortOrder] =
    useState<SortOrder>("default");

  const [selectedIds, setSelectedIds] = useState<string[]>(
    []
  );

  const [modal, setModal] = useState<ModalType>(null);
  const [selectedSong, setSelectedSong] =
    useState<Song | null>(null);

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Add/Edit fields
  const [title, setTitle] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [category, setCategory] = useState("");
  const [youtubeUrl, setYoutubeUrl] = useState("");

  const [formError, setFormError] = useState("");

  
const loadData = useCallback(
  async (showRefresh = false) => {
    setLastSongDoc(null);
    setHasMoreSongs(true);
    setAllSongsLoaded(false);

    if (showRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }

    setError("");
    setDuplicateSuccess("");

    try {
      const user = auth.currentUser;

      if (!user) {
        router.replace("/");
        return;
      }

      // Verify admin access.
      const adminRef = doc(db, "admins", user.uid);
      const adminSnapshot = await getDoc(adminRef);

      if (
        !adminSnapshot.exists() ||
        adminSnapshot.data().role !== "admin"
      ) {
        router.replace("/");
        return;
      }

      const [songsSnapshot, categoriesSnapshot] =
        await Promise.all([
          getDocs(
            query(
              collection(db, "shared_songs"),
              orderBy(documentId()),
              limit(SONGS_PAGE_SIZE)
            )
          ),
          getDocs(collection(db, "categories")),
        ]);

      const loadedSongs: Song[] = songsSnapshot.docs.map(
        (songDoc) => {
          const data = songDoc.data();

          return {
            id: songDoc.id,
            title: data.title || "",
            lyrics: data.lyrics || "",
            category: data.category || "",
            youtubeUrl: data.youtubeUrl || "",
            isFavorite: data.isFavorite,
            isUserCreated: data.isUserCreated,
            uploaderId: data.uploaderId,
            createdAt: data.createdAt || null,
            timestamp: data.timestamp || null,
            createdSequence:
              typeof data.createdSequence === "number"
                ? data.createdSequence
                : null,
          };
        }
      );

      // Save the first-page cursor.
      setLastSongDoc(
        songsSnapshot.docs.length > 0
          ? songsSnapshot.docs[songsSnapshot.docs.length - 1]
          : null
      );

      setHasMoreSongs(
        songsSnapshot.docs.length === SONGS_PAGE_SIZE
      );
      setAllSongsLoaded(
        songsSnapshot.docs.length < SONGS_PAGE_SIZE
      );

      const loadedCategories: Category[] =
        categoriesSnapshot.docs.map((categoryDoc) => {
          const data = categoryDoc.data();

          return {
            id: categoryDoc.id,
            name: data.name || "",
          };
        });

      setSongs(loadedSongs);
      setCategories(loadedCategories);
    } catch (err) {
      console.error("Songs loading error:", err);
      setError("Unable to load songs. Please try again.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  },
  [router]
);

const loadMoreSongs = useCallback(async () => {
  if (
    loadingMoreSongs ||
    !hasMoreSongs ||
    !lastSongDoc
  ) {
    return;
  }

  setLoadingMoreSongs(true);

  try {
    const nextQuery = query(
      collection(db, "shared_songs"),
      orderBy(documentId()),
      startAfter(lastSongDoc),
      limit(SONGS_PAGE_SIZE)
    );

    const snapshot = await getDocs(nextQuery);

    const nextSongs: Song[] = snapshot.docs.map((songDoc) => {
      const data = songDoc.data();

      return {
        id: songDoc.id,
        title: data.title || "",
        lyrics: data.lyrics || "",
        category: data.category || "",
        youtubeUrl: data.youtubeUrl || "",
        isFavorite: data.isFavorite,
        isUserCreated: data.isUserCreated,
        uploaderId: data.uploaderId,
        createdAt: data.createdAt || null,
        timestamp: data.timestamp || null,
        createdSequence:
          typeof data.createdSequence === "number"
            ? data.createdSequence
            : null,
      };
    });

    setSongs((previousSongs) => {
      const existingIds = new Set(
        previousSongs.map((song) => song.id)
      );

      return [
        ...previousSongs,
        ...nextSongs.filter(
          (song) => !existingIds.has(song.id)
        ),
      ];
    });

    if (snapshot.docs.length > 0) {
      setLastSongDoc(
        snapshot.docs[snapshot.docs.length - 1]
      );
    }

    setHasMoreSongs(
      snapshot.docs.length === SONGS_PAGE_SIZE
    );
    setAllSongsLoaded(
      snapshot.docs.length < SONGS_PAGE_SIZE
    );

  } catch (error) {
    console.error("Load more songs error:", error);
    setError("Failed to load more songs. Please try again.");
  } finally {
    setLoadingMoreSongs(false);
  }
 }, [
  loadingMoreSongs,
  hasMoreSongs,
  lastSongDoc,
 ]);
 const loadAllSongs = useCallback(async () => {
  if (
    allSongsLoaded ||
    loadingAllSongs ||
    loadingMoreSongs ||
    !lastSongDoc
  ) {
    return;
  }

  setLoadingAllSongs(true);

  try {
    let cursor = lastSongDoc;
    let hasMore = hasMoreSongs;
    const additionalSongs: Song[] = [];

    while (hasMore) {
      const nextQuery = query(
        collection(db, "shared_songs"),
        orderBy(documentId()),
        startAfter(cursor),
        limit(SONGS_PAGE_SIZE)
      );

      const snapshot = await getDocs(nextQuery);

      const pageSongs: Song[] = snapshot.docs.map((songDoc) => {
        const data = songDoc.data();

        return {
          id: songDoc.id,
          title: data.title || "",
          lyrics: data.lyrics || "",
          category: data.category || "",
          youtubeUrl: data.youtubeUrl || "",
          isFavorite: data.isFavorite,
          isUserCreated: data.isUserCreated,
          uploaderId: data.uploaderId,
          createdAt: data.createdAt || null,
          timestamp: data.timestamp || null,
          createdSequence:
            typeof data.createdSequence === "number"
              ? data.createdSequence
              : null,
        };
      });

      additionalSongs.push(...pageSongs);

      if (snapshot.docs.length > 0) {
        cursor = snapshot.docs[snapshot.docs.length - 1];
      }

      hasMore = snapshot.docs.length === SONGS_PAGE_SIZE;
    }

    setSongs((previousSongs) => {
      const existingIds = new Set(
        previousSongs.map((song) => song.id)
      );

      return [
        ...previousSongs,
        ...additionalSongs.filter(
          (song) => !existingIds.has(song.id)
        ),
      ];
    });

    setLastSongDoc(cursor);
    setHasMoreSongs(false);
    setAllSongsLoaded(true);
  } catch (error) {
    console.error("Full-library loading error:", error);
    setError(
      "Unable to load the complete song library for searching. Please try again."
    );
  } finally {
    setLoadingAllSongs(false);
  }
}, [
  allSongsLoaded,
  loadingAllSongs,
  loadingMoreSongs,
  lastSongDoc,
  hasMoreSongs,
]);


  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (!user) {
        router.replace("/");
        return;
      }

      loadData();
    });

    return () => unsubscribe();
  }, [loadData, router]);

  useEffect(() => {
  if (!search.trim()) {
    searchLoadAttemptedRef.current = false;
    return;
  }

  if (
    allSongsLoaded ||
    !lastSongDoc ||
    searchLoadAttemptedRef.current
  ) {
    return;
  }

  searchLoadAttemptedRef.current = true;
  void loadAllSongs();
}, [
  search,
  allSongsLoaded,
  lastSongDoc,
  loadAllSongs,
]);

useEffect(() => {
  if (
    !showDuplicates ||
    allSongsLoaded ||
    !lastSongDoc
  ) {
    return;
  }

  if (loadingMoreSongs || loadingAllSongs) {
    return;
  }

  void loadAllSongs();
}, [
  showDuplicates,
  allSongsLoaded,
  lastSongDoc,
  loadingMoreSongs,
  loadingAllSongs,
  loadAllSongs,
]);

  /*
   * Permanently block a song fingerprint and delete its Firestore
   * document in the same transaction.
   *
   * adminAlreadyVerified:
   * - false: verify admin permission inside this function.
   * - true: caller has already verified admin permission once.
   *
   * If the transaction fails, the song is not removed from the UI.
   * If the song document is already missing, no new block is created.
   */
    async function blockAndDeleteSong(
    songId: string,
    reason: string,
    adminAlreadyVerified = false
  ): Promise<boolean> {
    const user = auth.currentUser;

    if (!user) {
      throw new Error("Your session has expired. Please sign in again.");
    }

    if (!adminAlreadyVerified) {
      const adminSnapshot = await getDoc(
        doc(db, "admins", user.uid)
      );

      if (
        !adminSnapshot.exists() ||
        adminSnapshot.data()?.role !== "admin"
      ) {
        throw new Error("Only an administrator can delete songs.");
      }
    }

    const songRef = doc(db, "shared_songs", songId);

    return await runTransaction(
      db,
      async (transaction) => {
        const songSnapshot = await transaction.get(songRef);

        if (!songSnapshot.exists()) {
          return false;
        }

        const data = songSnapshot.data();
        const songTitle = String(data.title || "").trim();
        const songLyrics = String(data.lyrics || "").trim();

        if (!songTitle || !songLyrics) {
          throw new Error(
            `Cannot safely delete "${songTitle || "this song"}" because its title or lyrics are missing.`
          );
        }

        const fingerprint = await createSongFingerprint(
          songTitle,
          songLyrics
        );

        const blockedSongRef = doc(
          db,
          "blocked_song_duplicates",
          fingerprint
        );

        const blockedDocumentRef = doc(
          db,
          "blocked_shared_song_documents",
          songId
        );

        // Both protections and the deletion happen atomically.
        transaction.set(
          blockedSongRef,
          {
            title: songTitle,
            blockedAt: serverTimestamp(),
            blockedBy: user.uid,
            sourceSongId: songId,
            reason,
          },
          { merge: true }
        );

        transaction.set(
          blockedDocumentRef,
          {
            documentId: songId,
            title: songTitle,
            blockedAt: serverTimestamp(),
            blockedBy: user.uid,
            reason,
            sourceSongId: songId,
          },
          { merge: true }
        );

        transaction.delete(songRef);

        return true;
      },
      {
        maxAttempts: 1,
      }
    );
  }

  // Category options include both Firestore categories
  // and categories already used by existing songs.
  const categoryOptions = useMemo(() => {
    const names = new Set<string>();

    categories.forEach((item) => {
      if (item.name.trim()) {
        names.add(item.name.trim());
      }
    });

    songs.forEach((song) => {
      if (song.category.trim()) {
        names.add(song.category.trim());
      }
    });

    return Array.from(names).sort((a, b) =>
      a.localeCompare(b, "am")
    );
  }, [categories, songs]);


  const duplicateGroups = useMemo<DuplicateGroup[]>(() => {
  const grouped = new Map<string, Song[]>();

  songs.forEach((song) => {
    const normalizedTitle = normalizeSongText(song.title);
    const normalizedLyrics = normalizeSongText(song.lyrics);

    if (!normalizedTitle || !normalizedLyrics) return;

    const key = normalizedSongKey(song.title, song.lyrics);

    const group = grouped.get(key) || [];
    group.push(song);
    grouped.set(key, group);
  });

  return Array.from(grouped.entries())
    .filter(([, groupSongs]) => groupSongs.length > 1)
    .map(([key, groupSongs]) => ({
      key,
      title: groupSongs[0]?.title || "Untitled",
      songs: [...groupSongs].sort((a, b) => {
        const aDate =
          a.createdAt?.toMillis() ??
          a.timestamp?.toMillis() ??
          0;

        const bDate =
          b.createdAt?.toMillis() ??
          b.timestamp?.toMillis() ??
          0;

        return aDate - bDate;
      }),
    }))
    .sort((a, b) =>
      a.title.localeCompare(b.title, "am", {
        sensitivity: "base",
      })
    );
}, [songs]);

// KEEP THIS OUTSIDE useMemo

useEffect(() => {
  // Wait until every page has loaded before choosing default keepers.
  if (!allSongsLoaded) return;

  setKeepSongByGroup((current) => {
    const updated = { ...current };
    let changed = false;

    const activeGroupKeys = new Set(
      duplicateGroups.map((group) => group.key)
    );

    Object.keys(updated).forEach((key) => {
      if (!activeGroupKeys.has(key)) {
        delete updated[key];
        changed = true;
      }
    });

    duplicateGroups.forEach((group) => {
      const existingKeeper = group.songs.find(
        (song) => song.id === updated[group.key]
      );

      if (existingKeeper) return;

      const oldestSong = group.songs[0];

      if (oldestSong?.id) {
        updated[group.key] = oldestSong.id;
        changed = true;
      }
    });

    return changed ? updated : current;
  });
}, [duplicateGroups, allSongsLoaded]);


  const duplicateExtraCount = useMemo(
    () => duplicateGroups.reduce(
      (total, group) => total + group.songs.length - 1,
      0
    ),
    [duplicateGroups]
  );

  // Search + category filtering + alphabetical sorting.
  //
  // Search type:
  // - all      = title + lyrics + category
  // - name     = title only
  // - category = category only
  // - lyrics   = lyrics only
  //
  // Sort:
  // - default = Firestore/current order
  // - asc     = A → Z
  // - desc    = Z → A
  const filteredSongs = useMemo(() => {
    const query = search.trim().toLowerCase();

    const result = songs.filter((song) => {
      let matchesSearch = true;

      if (query) {
        const titleText = song.title.toLowerCase();
        const lyricsText = song.lyrics.toLowerCase();
        const categoryText =
          song.category.toLowerCase();

        if (searchType === "name") {
          matchesSearch = titleText.includes(query);
        } else if (searchType === "category") {
          matchesSearch =
            categoryText.includes(query);
        } else if (searchType === "lyrics") {
          matchesSearch = lyricsText.includes(query);
        } else {
          matchesSearch =
            titleText.includes(query) ||
            lyricsText.includes(query) ||
            categoryText.includes(query);
        }
      }

      const matchesCategory =
        categoryFilter === "all" ||
        song.category === categoryFilter;

      return matchesSearch && matchesCategory;
    });

    if (sortOrder === "asc") {
      result.sort((a, b) =>
        a.title.localeCompare(b.title, "am", {
          sensitivity: "base",
        })
      );
    }

    if (sortOrder === "desc") {
      result.sort((a, b) =>
        b.title.localeCompare(a.title, "am", {
          sensitivity: "base",
        })
      );
    }

    return result;
  }, [
    songs,
    search,
    searchType,
    categoryFilter,
    sortOrder,
  ]);

  const audioCount = useMemo(
    () =>
      songs.filter((song) => song.youtubeUrl.trim())
        .length,
    [songs]
  );

  const selectedCount = selectedIds.length;

  const allVisibleSelected =
    filteredSongs.length > 0 &&
    filteredSongs.every((song) =>
      selectedIds.includes(song.id)
    );

  function openView(song: Song) {
    setSelectedSong(song);
    setModal("view");
  }

  function openEdit(song: Song) {
    setSelectedSong(song);
    setTitle(song.title);
    setLyrics(song.lyrics);
    setCategory(song.category);
    setYoutubeUrl(song.youtubeUrl);
    setFormError("");
    setModal("edit");
  }

  function openAdd() {
    setSelectedSong(null);
    setTitle("");
    setLyrics("");
    setCategory(categoryOptions[0] || "");
    setYoutubeUrl("");
    setFormError("");
    setModal("add");
  }

  function closeModal() {
    if (saving) return;

    setModal(null);
    setSelectedSong(null);
    setFormError("");
  }

  function toggleSelection(id: string) {
    setSelectedIds((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id]
    );
  }

  function toggleSelectAllVisible() {
    const visibleIds = filteredSongs.map(
      (song) => song.id
    );

    if (allVisibleSelected) {
      setSelectedIds((current) =>
        current.filter(
          (id) => !visibleIds.includes(id)
        )
      );
    } else {
      setSelectedIds((current) => {
        const next = new Set(current);

        visibleIds.forEach((id) => next.add(id));

        return Array.from(next);
      });
    }
  }

  function clearFilters() {
    setSearch("");
    setSearchType("all");
    setCategoryFilter("all");
    setSortOrder("default");
  }

  function validateSongForm() {
    if (!title.trim()) {
      setFormError("Song title is required.");
      return false;
    }

    if (!lyrics.trim()) {
      setFormError("Lyrics are required.");
      return false;
    }

    if (lyrics.trim().length < 30) {
      setFormError(
        `Lyrics must contain at least 30 characters. Current: ${lyrics.trim().length}.`
      );
      return false;
    }

    if (!category.trim()) {
      setFormError("Please select a category.");
      return false;
    }

    return true;
  }

  
  async function handleSave(event: FormEvent) {
    event.preventDefault();

    if (!validateSongForm()) return;

    setSaving(true);
    setFormError("");

    try {
      const user = auth.currentUser;

      if (!user) {
        setFormError(
          "Your session has expired. Please sign in again."
        );
        return;
      }

      const normalizedTitle =
        normalizeDuplicateTitle(title);

      const duplicate = songs.find(
        (song) =>
          normalizeDuplicateTitle(song.title) ===
            normalizedTitle &&
          song.id !== selectedSong?.id
      );

      if (duplicate) {
        setFormError(
          `A song with the title "${duplicate.title}" already exists.`
        );
        return;
      }

      const newTitle = title.trim();
      const newLyrics = lyrics.trim();
      const newCategory = category.trim();
      const newYoutubeUrl = youtubeUrl.trim();

      /*
       * Check the permanent blocklist when:
       * - Adding a new song.
       * - Editing an existing song's title or lyrics.
       *
       * Editing only its category or YouTube URL does not
       * require a new fingerprint check.
       */
      const shouldCheckBlocklist =
        modal === "add" ||
        (modal === "edit" &&
          selectedSong !== null &&
          (
            normalizeSongText(selectedSong.title) !==
              normalizeSongText(newTitle) ||
            normalizeSongText(selectedSong.lyrics) !==
              normalizeSongText(newLyrics)
          ));

      const fingerprint = shouldCheckBlocklist
        ? await createSongFingerprint(newTitle, newLyrics)
        : null;

            if (modal === "add") {
        const newSongRef = doc(
          collection(db, "shared_songs")
        );

        const metadataRef = doc(
          db,
          "shared_songs_meta",
          "global"
        );

        await runTransaction(db, async (transaction) => {
          // All reads must happen before any writes.
          let blockedSnapshot = null;

          if (fingerprint) {
            const blockedSongRef = doc(
              db,
              "blocked_song_duplicates",
              fingerprint
            );

            blockedSnapshot =
              await transaction.get(blockedSongRef);
          }

          const metadataSnapshot =
            await transaction.get(metadataRef);

          if (blockedSnapshot?.exists()) {
            throw new Error("BLOCKED_SONG_DUPLICATE");
          }

          // Do not silently restart the sequence at 1 when
          // existing songs already exist.
          if (!metadataSnapshot.exists() && songs.length > 0) {
            throw new Error(
              "MISSING_SHARED_SEQUENCE_METADATA"
            );
          }

          const currentSequence = metadataSnapshot.exists()
            ? Number(metadataSnapshot.data().lastSequence)
            : 0;

          if (
            !Number.isSafeInteger(currentSequence) ||
            currentSequence < 0
          ) {
            throw new Error(
              "INVALID_SHARED_SEQUENCE_METADATA"
            );
          }

          // Detect an obviously outdated metadata counter.
          const highestKnownSequence = songs.reduce(
            (highest, song) =>
              Math.max(
                highest,
                song.createdSequence ?? 0
              ),
            0
          );

          if (currentSequence < highestKnownSequence) {
            throw new Error(
              "SHARED_SEQUENCE_METADATA_OUTDATED"
            );
          }

          const nextSequence = currentSequence + 1;

          // Update sequence metadata atomically with song creation.
          transaction.set(
            metadataRef,
            {
              lastSequence: nextSequence,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );

          transaction.set(newSongRef, {
            title: newTitle,
            lyrics: newLyrics,
            category: newCategory,
            youtubeUrl: newYoutubeUrl,
            isFavorite: false,
            isUserCreated: true,
            uploaderId: user.uid,
            createdAt: serverTimestamp(),
            timestamp: serverTimestamp(),
            createdSequence: nextSequence,
          });
        });

        const newSong: Song = {
          id: newSongRef.id,
          title: newTitle,
          lyrics: newLyrics,
          category: newCategory,
          youtubeUrl: newYoutubeUrl,
          isFavorite: false,
          isUserCreated: true,
          uploaderId: user.uid,
          createdAt: null,
          timestamp: null,
          createdSequence: undefined,
        };

        setSongs((current) => [newSong, ...current]);
      } else if (modal === "edit") {
        if (!selectedSong) {
          throw new Error("SONG_NOT_FOUND");
        }

        const songRef = doc(
          db,
          "shared_songs",
          selectedSong.id
        );

        await runTransaction(db, async (transaction) => {
          // Confirm the song still exists.
          const songSnapshot =
            await transaction.get(songRef);

          if (!songSnapshot.exists()) {
            throw new Error("SONG_NOT_FOUND");
          }

          // Check the blocklist inside the same transaction.
          if (fingerprint) {
            const blockedSongRef = doc(
              db,
              "blocked_song_duplicates",
              fingerprint
            );

            const blockedSnapshot =
              await transaction.get(blockedSongRef);

            if (blockedSnapshot.exists()) {
              throw new Error("BLOCKED_SONG_DUPLICATE");
            }
          }

          // Update only after all required reads succeed.
          transaction.update(songRef, {
            title: newTitle,
            lyrics: newLyrics,
            category: newCategory,
            youtubeUrl: newYoutubeUrl,
          });
        });

        setSongs((current) =>
          current.map((song) =>
            song.id === selectedSong.id
              ? {
                  ...song,
                  title: newTitle,
                  lyrics: newLyrics,
                  category: newCategory,
                  youtubeUrl: newYoutubeUrl,
                }
              : song
          )
        );
      }

      setModal(null);
      setSelectedSong(null);
      setFormError("");
    } catch (err) {
      console.error("Save song error:", err);

      if (
        err instanceof Error &&
        err.message === "BLOCKED_SONG_DUPLICATE"
      ) {
        setFormError(
          "This song was previously deleted. It cannot be added again with the same title and lyrics."
        );
            } else if (
        err instanceof Error &&
        err.message === "MISSING_SHARED_SEQUENCE_METADATA"
      ) {
        setFormError(
          "Shared song sequence metadata is missing. Initialize shared_songs_meta/global before adding songs."
        );
      } else if (
        err instanceof Error &&
        err.message === "INVALID_SHARED_SEQUENCE_METADATA"
      ) {
        setFormError(
          "The shared song sequence metadata is invalid. Please check lastSequence in Firestore."
        );
      } else if (
        err instanceof Error &&
        err.message === "SHARED_SEQUENCE_METADATA_OUTDATED"
      ) {
        setFormError(
          "The shared song sequence counter is behind existing songs. Please repair the metadata before adding another song."
        );
      }
    } finally {
      setSaving(false);
    }
  }


  async function deleteSong(song: Song) {
    const confirmed = window.confirm(
      `Delete "${song.title}"?\n\nThis action cannot be undone.`
    );

    if (!confirmed) return;

    setDeleting(true);
    setError("");

    try {
      const deleted = await blockAndDeleteSong(
        song.id,
        "admin_delete"
      );

      if (!deleted) {
        setError("This song no longer exists. Refresh the page.");
        return;
      }

      setSongs((current) =>
        current.filter((item) => item.id !== song.id)
      );

      setSelectedIds((current) =>
        current.filter((id) => id !== song.id)
      );

      if (selectedSong?.id === song.id) {
        setSelectedSong(null);
        setModal(null);
      }
    } catch (err) {
      console.error("Delete song error:", err);
      setError(
        err instanceof Error
          ? err.message
          : "Unable to delete the song."
      );
    } finally {
      setDeleting(false);
    }
  }

  async function deleteSelected() {
    if (selectedIds.length === 0 || deleting || duplicateDeletingId) return;

    const selectedSongs = songs.filter((song) =>
      selectedIds.includes(song.id)
    );

    if (selectedSongs.length === 0) {
      setSelectedIds([]);
      return;
    }

    const preview = selectedSongs
      .slice(0, 5)
      .map((song) => `• ${song.title}`)
      .join("\n");

    const extra =
      selectedSongs.length > 5
        ? `\n• And ${selectedSongs.length - 5} more...`
        : "";

    const confirmed = window.confirm(
      `Delete ${selectedSongs.length} selected song(s)?\n\n${preview}${extra}\n\nEach song will be added to the permanent deletion blocklist.`
    );

    if (!confirmed) return;

    setDeleting(true);
    setError("");

    const deletedIds: string[] = [];

    try {
      const user = auth.currentUser;

      if (!user) {
        router.replace("/");
        throw new Error("Your session has expired. Please sign in again.");
      }

      // Verify administrator permission once before the bulk operation.
      const adminSnapshot = await getDoc(
        doc(db, "admins", user.uid)
      );

      if (
        !adminSnapshot.exists() ||
        adminSnapshot.data()?.role !== "admin"
      ) {
        router.replace("/");
        throw new Error("Only an administrator can delete songs.");
      }

      // Sequential deletion lets us track successful transactions.
      // Admin permission has already been checked, so avoid reading
      // the same admin document again for every selected song.
      for (const song of selectedSongs) {
        const deleted = await blockAndDeleteSong(
          song.id,
          "admin_bulk_delete",
          true
        );

        if (deleted) {
          deletedIds.push(song.id);
        }
      }

      setSongs((current) =>
        current.filter(
          (song) => !deletedIds.includes(song.id)
        )
      );

      setSelectedIds((current) =>
        current.filter(
          (id) => !deletedIds.includes(id)
        )
      );

      if (selectedSong && deletedIds.includes(selectedSong.id)) {
        setSelectedSong(null);
        setModal(null);
      }

      if (deletedIds.length !== selectedSongs.length) {
        setError(
          `Deleted ${deletedIds.length} of ${selectedSongs.length} selected songs. Refresh the page and review the remaining songs.`
        );
      }
    } catch (err) {
      console.error("Bulk delete error:", err);

      if (deletedIds.length > 0) {
        setSongs((current) =>
          current.filter(
            (song) => !deletedIds.includes(song.id)
          )
        );

        setSelectedIds((current) =>
          current.filter(
            (id) => !deletedIds.includes(id)
          )
        );
      }

      setError(
        err instanceof Error
          ? `Deleted ${deletedIds.length} song(s). ${err.message}`
          : `Deleted ${deletedIds.length} song(s), but some songs could not be deleted.`
      );
    } finally {
      setDeleting(false);
    }
  }

  // Delete copies from one duplicate-title group while preserving
  // the one song explicitly selected by the admin.
  async function deleteDuplicateCopies(group: DuplicateGroup) {
    if (
  bulkDeletingDuplicates ||
  duplicateDeletingId ||
  deleting ||
  saving
) {
  return;
}

    const keeperId = keepSongByGroup[group.key];
    const keeper = group.songs.find((song) => song.id === keeperId);

    if (!keeper) {
      setError("Choose which song to keep before deleting duplicates.");
      return;
    }

    const duplicateCopies = group.songs.filter(
      (song) => song.id !== keeper.id
    );

    if (duplicateCopies.length === 0) return;

    const confirmed = window.confirm(
      `Keep "${keeper.title}" and permanently delete ${duplicateCopies.length} other song(s) with the same title?\n\nEach deleted song will be added to the permanent deletion blocklist. The song you selected to keep will not be deleted. Compare the lyrics and category before continuing.`
    );

    if (!confirmed) return;

    setDuplicateDeletingId(group.key);
    setError("");
    setDuplicateSuccess("");

    const deletedIds: string[] = [];

    try {
      const user = auth.currentUser;

      if (!user) {
        router.replace("/");
        setError("Your session has expired. Please sign in again.");
        return;
      }

      // Verify administrator access once before destructive changes.
      const adminSnapshot = await getDoc(
        doc(db, "admins", user.uid)
      );

      if (
        !adminSnapshot.exists() ||
        adminSnapshot.data()?.role !== "admin"
      ) {
        setError("Only an administrator can delete duplicate songs.");
        router.replace("/");
        return;
      }

      // Admin permission has already been verified.
      // Block and delete each duplicate in one transaction.
      for (const duplicate of duplicateCopies) {
        const deleted = await blockAndDeleteSong(
          duplicate.id,
          "duplicate_cleanup",
          true
        );

        if (deleted) {
          deletedIds.push(duplicate.id);
        }
      }

      if (deletedIds.length > 0) {
        setDuplicateSuccess(
          `Removed ${deletedIds.length} duplicate song copy/copies. Kept "${keeper.title}". Deleted copies were added to the permanent blocklist.`
        );
      }

      if (deletedIds.length !== duplicateCopies.length) {
        setError(
          `Removed ${deletedIds.length} of ${duplicateCopies.length} duplicate copies. Refresh and review the group again.`
        );
      }
    } catch (err) {
      console.error("Delete duplicate songs error:", err);

      if (deletedIds.length > 0) {
        setError(
          `Deleted ${deletedIds.length} duplicate copy/copies, but one or more remaining copies could not be deleted. Refresh and review the group again.`
        );
      } else {
        setError(
          err instanceof Error
            ? err.message
            : "Unable to delete duplicate songs. Check Firestore permissions and try again."
        );
      }
    } finally {
      // Reflect any deletions that succeeded, even if another deletion failed.
      if (deletedIds.length > 0) {
        setSongs((current) =>
          current.filter((song) => !deletedIds.includes(song.id))
        );

        setSelectedIds((current) =>
          current.filter((id) => !deletedIds.includes(id))
        );

        if (selectedSong && deletedIds.includes(selectedSong.id)) {
          setSelectedSong(null);
          setModal(null);
        }
      }

      setDuplicateDeletingId("");
    }
  }



async function deleteAllDuplicateCopies() {
  if (
    bulkDeletingDuplicates ||
    duplicateDeletingId ||
    deleting ||
    saving
  ) {
    return;
  }

  if (!allSongsLoaded) {
    setError("Load the complete song library before deleting all duplicates.");
    return;
  }

  // Validate every keeper before preparing any deletion.
  const deletionTasks: { song: Song }[] = [];

  for (const group of duplicateGroups) {
    const keeperId =
      keepSongByGroup[group.key] || group.songs[0]?.id;

    const keeperExists = group.songs.some(
      (song) => song.id === keeperId
    );

    if (!keeperId || !keeperExists) {
      setError(
        `Could not verify the song to keep in the group "${group.title}". Please review the group before deleting.`
      );
      return;
    }

    for (const song of group.songs) {
      if (song.id !== keeperId) {
        deletionTasks.push({ song });
      }
    }
  }

  if (deletionTasks.length === 0) {
    setDuplicateSuccess("No exact duplicate copies need to be deleted.");
    return;
  }

  const confirmed = window.confirm(
    `You are about to permanently delete ${deletionTasks.length} exact duplicate song copies across ${duplicateGroups.length} groups.\n\nOne selected song will remain in every group.\n\nEvery deleted song will be added to the permanent deletion blocklist.\n\nDo you want to continue?`
  );

  if (!confirmed) return;

  setBulkDeletingDuplicates(true);
  setError("");
  setDuplicateSuccess("");

  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  let quotaReached = false;

  try {
    const user = auth.currentUser;

    if (!user) {
      router.replace("/");
      throw new Error("Your session has expired. Please sign in again.");
    }

    const adminSnapshot = await getDoc(
      doc(db, "admins", user.uid)
    );

    if (
      !adminSnapshot.exists() ||
      adminSnapshot.data()?.role !== "admin"
    ) {
      router.replace("/");
      throw new Error("Only an administrator can delete duplicate songs.");
    }

    // Process one transaction at a time.
    for (const task of deletionTasks) {
      try {
        const deleted = await blockAndDeleteSong(
          task.song.id,
          "duplicate_cleanup",
          true
        );

        if (deleted) {
          deletedIds.push(task.song.id);
        } else {
          // The document was already missing.
          failedIds.push(task.song.id);
        }
      } catch (error) {
        console.error(
          `Failed to delete duplicate song ${task.song.id}:`,
          error
        );

        failedIds.push(task.song.id);

        const errorCode =
          typeof error === "object" &&
          error !== null &&
          "code" in error
            ? String(error.code).toLowerCase()
            : "";

        const errorMessage =
          error instanceof Error
            ? error.message.toLowerCase()
            : "";

        if (
          errorCode.includes("resource-exhausted") ||
          errorCode.includes("quota-exceeded") ||
          errorMessage.includes("quota") ||
          errorMessage.includes("resource exhausted")
        ) {
          quotaReached = true;
          break;
        }
      }
    }

    if (deletedIds.length > 0) {
      setDuplicateSuccess(
        `Successfully deleted ${deletedIds.length} duplicate copies.`
      );
    }

    if (quotaReached) {
      setError(
        `Firestore quota was reached. Deleted ${deletedIds.length} copies; ${failedIds.length} copies remain unprocessed or failed. Wait for quota availability, then refresh and review the remaining duplicates.`
      );
    } else if (failedIds.length > 0) {
      setError(
        `Deleted ${deletedIds.length} copies, but ${failedIds.length} could not be deleted. Refresh and review the remaining duplicates.`
      );
    } else if (deletedIds.length === 0) {
      setDuplicateSuccess("No duplicate copies required deletion.");
    }
  } catch (error) {
    console.error("Mass duplicate deletion error:", error);

    setError(
      error instanceof Error
        ? error.message
        : "Unable to complete mass duplicate deletion."
    );
  } finally {
    if (deletedIds.length > 0) {
      setSongs((current) =>
        current.filter((song) => !deletedIds.includes(song.id))
      );

      setSelectedIds((current) =>
        current.filter((id) => !deletedIds.includes(id))
      );

      if (selectedSong && deletedIds.includes(selectedSong.id)) {
        setSelectedSong(null);
        setModal(null);
      }
    }

    setBulkDeletingDuplicates(false);
  }
}



  function formatDate(song: Song) {
    const date = song.createdAt || song.timestamp;

    if (!date || !(date instanceof Timestamp)) {
      return "Recently";
    }

    return date.toDate().toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl space-y-6">
        <div className="animate-pulse">
          <div className="h-8 w-48 rounded-lg bg-slate-200" />

          <div className="mt-3 h-4 w-72 rounded bg-slate-200" />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-28 rounded-2xl border border-slate-200 bg-white"
            />
          ))}
        </div>

        <div className="h-[500px] animate-pulse rounded-2xl border border-slate-200 bg-white" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      {/* Heading */}
      <section className="flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
        <div>
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-emerald-600">
            <Music2 size={17} />
            Content Management
          </div>

          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Songs
          </h1>

          <p className="mt-2 text-sm text-slate-500">
            Manage your Netsir songs, lyrics, categories,
            and audio.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => {
              setShowDuplicates((current) => !current);
              setDuplicateSuccess("");
            }}
            className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-semibold shadow-sm transition ${
              showDuplicates
                ? "border-amber-300 bg-amber-50 text-amber-800"
                : "border-amber-200 bg-white text-amber-700 hover:bg-amber-50"
            }`}
          >
            <Copy size={16} />
            {showDuplicates ? "Hide Duplicates" : "Find Duplicates"}
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">
              {duplicateExtraCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => loadData(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw
              size={16}
              className={
                refreshing ? "animate-spin" : ""
              }
            />
            Refresh
          </button>

          <button
            type="button"
            onClick={openAdd}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm shadow-emerald-200 transition hover:bg-emerald-700"
          >
            <Plus size={17} />
            Add Song
          </button>
        </div>
        {hasMoreSongs && songs.length > 0 && (
  <div className="flex justify-center border-t border-slate-100 p-5">
    <button
      type="button"
      onClick={loadMoreSongs}
      disabled={loadingMoreSongs}
      className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {loadingMoreSongs ? (
        <>
          <RefreshCw size={15} className="animate-spin" />
          Loading...
        </>
      ) : (
        <>
          <ChevronDown size={16} />
          Load More Songs
        </>
      )}
    </button>
  </div>
)}

      </section>

      {/* Error */}
      {error && (
        <div className="flex items-center gap-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <AlertCircle size={18} />

          <span className="flex-1">{error}</span>

          <button
            type="button"
            onClick={() => setError("")}
            className="rounded-lg p-1 hover:bg-red-100"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Duplicate review panel */}
      {showDuplicates && (
        <section className="overflow-hidden rounded-2xl border border-amber-200 bg-white shadow-sm">
          <div className="flex flex-col gap-3 border-b border-amber-100 bg-amber-50/70 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
            <div>
              <div className="flex items-center gap-2 text-amber-800">
                <AlertTriangle size={18} />
                <h2 className="font-semibold">Duplicate Songs</h2>
              </div>
                <p className="mt-1 text-xs leading-5 text-amber-800/80">
                Found {duplicateGroups.length} exact duplicate group(s) and {duplicateExtraCount} extra copy/copies. Songs are grouped only when both normalized titles and normalized lyrics match.
              </p>
            </div>

              <button
                onClick={() => void deleteAllDuplicateCopies()}
                disabled={
                  bulkDeletingDuplicates ||
                  !!duplicateDeletingId ||
                  deleting ||
                  saving ||
                  loadingAllSongs ||
                  !allSongsLoaded ||
                  duplicateExtraCount === 0
                }
                className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {bulkDeletingDuplicates
                  ? "Deleting duplicates..."
                  : `Delete All Exact Duplicates (${duplicateExtraCount})`}
              </button>

            <button
              type="button"
              onClick={() => loadData(true)}
              disabled={refreshing || !!duplicateDeletingId}
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-amber-200 bg-white px-3.5 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-60"
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
              Refresh duplicate scan
            </button>
          </div>

          {duplicateSuccess && (
            <div className="border-b border-emerald-100 bg-emerald-50 px-5 py-3 text-sm text-emerald-700 sm:px-6">
              <span className="inline-flex items-start gap-2">
                <CheckCircle2 size={17} className="mt-0.5 shrink-0" />
                {duplicateSuccess}
              </span>
            </div>
          )}

                  {loadingAllSongs && (
          <div className="border-b border-emerald-100 bg-emerald-50 px-5 py-3 text-sm text-emerald-700">
            <span className="inline-flex items-center gap-2">
              <RefreshCw size={16} className="animate-spin" />
              Scanning the complete song library for exact duplicates...
            </span>
          </div>
        )}

        {duplicateGroups.length === 0 && !allSongsLoaded ? (
          <div className="flex min-h-48 flex-col items-center justify-center px-6 py-10 text-center">
            <RefreshCw size={24} className="animate-spin text-emerald-600" />
            <p className="mt-3 font-semibold text-slate-800">
              Checking all songs...
            </p>
            <p className="mt-1 text-sm text-slate-500">
              The duplicate count will be available when the complete scan finishes.
            </p>
          </div>
        ) : duplicateGroups.length === 0 ? (
            <div className="flex min-h-48 flex-col items-center justify-center px-6 py-10 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-600">
                <CheckCircle2 size={23} />
              </div>
              <p className="font-semibold text-slate-800">No duplicate titles found</p>
              <p className="mt-1 max-w-md text-sm leading-6 text-slate-500">
                Every song title is unique according to the current matching rules.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              
              {loadingAllSongs && (
                <div className="mb-4 flex items-center gap-2 rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
                  <RefreshCw size={16} className="animate-spin" />
                  Loading the complete song library for duplicate detection...
                </div>
              )}
              {duplicateGroups.map((group) => {
                const keeperId = keepSongByGroup[group.key] || "";
                const isDeletingThisGroup = duplicateDeletingId === group.key;

                return (
                  <div key={group.key} className="p-4 sm:p-6">
                    <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div>
                        <h3 className="break-words text-base font-bold text-slate-900">
                          {group.title || "Untitled"}
                        </h3>
                        <p className="mt-1 text-xs text-slate-500">
                          {group.songs.length} songs have matching normalized titles and lyrics. Select the one to keep; the others will be deleted.                        </p>
                      </div>
                      <span className="inline-flex w-fit shrink-0 items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800">
                        {group.songs.length - 1} extra {group.songs.length - 1 === 1 ? "copy" : "copies"}
                      </span>
                    </div>

                    <div className="grid gap-3 lg:grid-cols-2">
                      {group.songs.map((song) => {
                        const isKeeper = keeperId === song.id;

                        return (
                          <label
                            key={song.id}
                            className={`block cursor-pointer rounded-xl border p-4 transition ${
                              isKeeper
                                ? "border-emerald-400 bg-emerald-50/70 ring-2 ring-emerald-100"
                                : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50"
                            }`}
                          >
                            <div className="flex items-start gap-3">
                              <input
                                type="radio"
                                name={`keep-duplicate-${group.key}`}
                                checked={isKeeper}
                                onChange={() => {
                                  setKeepSongByGroup((current) => ({
                                    ...current,
                                    [group.key]: song.id,
                                  }));
                                  setDuplicateSuccess("");
                                }}
                                disabled={!!duplicateDeletingId}
                                className="mt-1 h-4 w-4 accent-emerald-600"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <p className="break-words text-sm font-semibold text-slate-800">
                                    {song.title || "Untitled"}
                                  </p>
                                  {isKeeper && (
                                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-emerald-700">
                                      Keep this one
                                    </span>
                                  )}
                                </div>
                                <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-slate-500">
                                  <span className="rounded-md bg-slate-100 px-2 py-1">
                                    {song.category || "Uncategorized"}
                                  </span>
                                  <span className="rounded-md bg-slate-100 px-2 py-1">
                                    {formatDate(song)}
                                  </span>
                                  {song.youtubeUrl && (
                                    <a
                                      href={song.youtubeUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={(event) => event.stopPropagation()}
                                      className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-1 font-medium text-blue-700 hover:bg-blue-100"
                                    >
                                      <ExternalLink size={11} /> Audio
                                    </a>
                                  )}
                                </div>
                                <p className="mt-3 whitespace-pre-wrap break-words text-xs leading-5 text-slate-600">
                                  {song.lyrics
                                    ? `${song.lyrics.slice(0, 260)}${song.lyrics.length > 260 ? "…" : ""}`
                                    : "No lyrics available."}
                                </p>
                                <p className="mt-3 break-all font-mono text-[10px] text-slate-400">
                                  ID: {song.id}
                                </p>
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>

                    <div className="mt-4 flex flex-col gap-3 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
                      <p className="text-xs leading-5 text-slate-500">
                        {keeperId
                          ? `The selected song will remain. ${group.songs.length - 1} other copy/copies will be deleted.`
                          : "Choose the song you want to keep before deleting the other copies."}
                      </p>
                      <button
                        type="button"
                        onClick={() => void deleteDuplicateCopies(group)}
                        disabled={!keeperId || !!duplicateDeletingId || deleting || saving}
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isDeletingThisGroup ? (
                          <RefreshCw size={16} className="animate-spin" />
                        ) : (
                          <Trash2 size={16} />
                        )}
                        {isDeletingThisGroup ? "Deleting duplicates..." : "Delete duplicates, keep selected"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Statistics */}
      <section className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
              <ListMusic size={21} />
            </div>

            <div>
              <p className="text-xs font-medium text-slate-400">
                Total Songs
              </p>

              <p className="mt-1 text-2xl font-bold text-slate-900">
                {songs.length}
              </p>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
              <FolderOpen size={21} />
            </div>

            <div>
              <p className="text-xs font-medium text-slate-400">
                Categories
              </p>

              <p className="mt-1 text-2xl font-bold text-slate-900">
                {categoryOptions.length}
              </p>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-violet-50 text-violet-600">
              <ExternalLink size={21} />
            </div>

            <div>
              <p className="text-xs font-medium text-slate-400">
                With Audio
              </p>

              <p className="mt-1 text-2xl font-bold text-slate-900">
                {audioCount}
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Main card */}
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        {/* Toolbar */}
        <div className="border-b border-slate-100 p-4 sm:p-5">
          <div className="flex flex-col gap-3 lg:flex-row">
            {/* Search type */}
            <div className="relative lg:w-44">
              <select
                value={searchType}
                onChange={(event) =>
                  setSearchType(
                    event.target.value as SearchType
                  )
                }
                className="h-11 w-full appearance-none rounded-xl border border-slate-200 bg-slate-50 px-4 pr-10 text-sm font-medium text-slate-700 outline-none transition focus:border-emerald-400 focus:bg-white focus:ring-4 focus:ring-emerald-50"
              >
                <option value="all">
                  All Fields
                </option>

                <option value="name">
                  Name
                </option>

                <option value="category">
                  Category
                </option>

                <option value="lyrics">
                  Lyrics
                </option>
              </select>

              <ChevronDown
                size={16}
                className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400"
              />
            </div>

            {/* Search input */}
            <div className="relative flex-1">
              <Search
                size={18}
                className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
              />

              <input
                type="text"
                value={search}
                onChange={(event) =>
                  setSearch(event.target.value)
                }
                placeholder={
                  searchType === "name"
                    ? "Search by song name..."
                    : searchType === "category"
                      ? "Search by category..."
                      : searchType === "lyrics"
                        ? "Search in lyrics..."
                        : "Search by name, lyrics, or category..."
                }
                className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50 pl-10 pr-10 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-400 focus:bg-white focus:ring-4 focus:ring-emerald-50"
              />

              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                >
                  <X size={15} />
                </button>
              )}
            </div>

            {/* Category filter */}
            <div className="relative lg:w-56">
              <FolderOpen
                size={16}
                className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
              />

              <select
                value={categoryFilter}
                onChange={(event) =>
                  setCategoryFilter(event.target.value)
                }
                className="h-11 w-full appearance-none rounded-xl border border-slate-200 bg-slate-50 pl-10 pr-10 text-sm text-slate-700 outline-none focus:border-emerald-400 focus:bg-white focus:ring-4 focus:ring-emerald-50"
              >
                <option value="all">
                  All Categories
                </option>

                {categoryOptions.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>

              <ChevronDown
                size={16}
                className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400"
              />
            </div>

            {/* Alphabetical sorting */}
            <div className="relative lg:w-48">
              <select
                value={sortOrder}
                onChange={(event) =>
                  setSortOrder(
                    event.target.value as SortOrder
                  )
                }
                className="h-11 w-full appearance-none rounded-xl border border-slate-200 bg-slate-50 px-4 pr-10 text-sm font-medium text-slate-700 outline-none transition focus:border-emerald-400 focus:bg-white focus:ring-4 focus:ring-emerald-50"
              >
                <option value="default">
                  Default Order
                </option>

                <option value="asc">
                  A → Z
                </option>

                <option value="desc">
                  Z → A
                </option>
              </select>

              <ChevronDown
                size={16}
                className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400"
              />
            </div>
          </div>

          {/* Results summary */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-400">
              Showing{" "}
              <span className="font-semibold text-slate-600">
                {filteredSongs.length}
              </span>{" "}
              of{" "}
              <span className="font-semibold text-slate-600">
                {songs.length}
              </span>{" "}
              songs
            </p>

            {(search ||
              searchType !== "all" ||
              categoryFilter !== "all" ||
              sortOrder !== "default") && (
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-medium text-emerald-600 hover:text-emerald-700"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>

        {/* Active search/sort information */}
        {(search ||
          searchType !== "all" ||
          sortOrder !== "default") && (
          <div className="border-b border-slate-100 bg-slate-50/50 px-4 py-2.5 sm:px-5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
              {(search || searchType !== "all") && (
                <span>
                  Searching{" "}
                  <span className="font-semibold text-slate-700">
                    {searchType === "name"
                      ? "song names"
                      : searchType === "category"
                        ? "categories"
                        : searchType === "lyrics"
                          ? "lyrics"
                          : "all fields"}
                  </span>
                  {search && (
                    <>
                      {" "}
                      for{" "}
                      <span className="font-semibold text-emerald-700">
                        "{search}"
                      </span>
                    </>
                  )}
                </span>
              )}

              {sortOrder !== "default" && (
                <span className="font-medium text-slate-600">
                  •{" "}
                  {sortOrder === "asc"
                    ? "A → Z"
                    : "Z → A"}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Bulk toolbar */}
        {selectedCount > 0 && (
          <div className="flex flex-col gap-3 border-b border-red-100 bg-red-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div className="flex items-center gap-2 text-sm font-medium text-red-700">
              <CheckCircle2 size={17} />

              {selectedCount} song
              {selectedCount !== 1 ? "s" : ""} selected
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="rounded-lg px-3 py-2 text-xs font-medium text-slate-600 hover:bg-white"
              >
                Clear Selection
              </button>

              <button
                type="button"
                onClick={deleteSelected}
                disabled={deleting || !!duplicateDeletingId}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-3 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-60"
              >
                <Trash2 size={14} />

                {deleting
                  ? "Deleting..."
                  : `Delete ${selectedCount}`}
              </button>
            </div>
          </div>
        )}

        {/* Desktop table */}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full">
            <thead>
              <tr className="border-b border-slate-100 bg-slate-50/70">
                <th className="w-12 px-5 py-3 text-left">
                  <button
                    type="button"
                    onClick={toggleSelectAllVisible}
                    className="flex items-center justify-center text-slate-400 hover:text-emerald-600"
                    title="Select all visible"
                  >
                    {allVisibleSelected ? (
                      <CheckCircle2
                        size={18}
                        className="text-emerald-600"
                      />
                    ) : (
                      <Circle size={18} />
                    )}
                  </button>
                </th>

                <th className="px-3 py-3 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Song
                </th>

                <th className="px-3 py-3 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Category
                </th>

                <th className="px-3 py-3 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Audio
                </th>

                <th className="px-3 py-3 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Added
                </th>

                <th className="w-16 px-5 py-3" />
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100">
              {filteredSongs.map((song) => {
                const selected = selectedIds.includes(
                  song.id
                );

                return (
                  <tr
                    key={song.id}
                    className={`group transition hover:bg-slate-50 ${
                      selected ? "bg-red-50/50" : ""
                    }`}
                  >
                    <td className="px-5 py-4">
                      <button
                        type="button"
                        onClick={() =>
                          toggleSelection(song.id)
                        }
                        className="flex items-center justify-center text-slate-400 hover:text-emerald-600"
                      >
                        {selected ? (
                          <CheckCircle2
                            size={18}
                            className="text-emerald-600"
                          />
                        ) : (
                          <Circle size={18} />
                        )}
                      </button>
                    </td>

                    <td className="max-w-[360px] px-3 py-4">
                      <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-sm font-bold text-emerald-700">
                          {song.title
                            .trim()
                            .charAt(0) || "♪"}
                        </div>

                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-slate-800">
                            {song.title || "Untitled"}
                          </p>

                          <p className="mt-0.5 max-w-[300px] truncate text-xs text-slate-400">
                            {song.lyrics || "No lyrics"}
                          </p>
                        </div>
                      </div>
                    </td>

                    <td className="px-3 py-4">
                      <span className="inline-flex max-w-[150px] truncate rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
                        {song.category ||
                          "Uncategorized"}
                      </span>
                    </td>

                    <td className="px-3 py-4">
                      {song.youtubeUrl ? (
                        <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
                          <CheckCircle2 size={13} />
                          Available
                        </span>
                      ) : (
                        <span className="text-xs text-slate-400">
                          No audio
                        </span>
                      )}
                    </td>

                    <td className="px-3 py-4">
                      <span className="inline-flex items-center gap-1.5 text-xs text-slate-400">
                        <Clock3 size={13} />
                        {formatDate(song)}
                      </span>
                    </td>

                    <td className="px-5 py-4">
                      <div className="relative flex justify-end">
                        <details className="group/menu relative">
                          <summary className="flex h-9 w-9 cursor-pointer list-none items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                            <MoreVertical size={18} />
                          </summary>

                          <div className="absolute right-0 top-10 z-20 w-44 overflow-hidden rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl">
                            <button
                              type="button"
                              onClick={() =>
                                openView(song)
                              }
                              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs font-medium text-slate-600 hover:bg-slate-50"
                            >
                              <Eye size={15} />
                              View Song
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                openEdit(song)
                              }
                              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs font-medium text-slate-600 hover:bg-slate-50"
                            >
                              <Pencil size={15} />
                              Edit Song
                            </button>

                            {song.youtubeUrl && (
                              <a
                                href={song.youtubeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs font-medium text-slate-600 hover:bg-slate-50"
                              >
                                <ExternalLink
                                  size={15}
                                />
                                Open Audio
                              </a>
                            )}

                            <div className="my-1 border-t border-slate-100" />

                            <button
                              type="button"
                              onClick={() =>
                                deleteSong(song)
                              }
                              disabled={deleting || !!duplicateDeletingId}
                              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                            >
                              <Trash2 size={15} />
                              Delete
                            </button>
                          </div>
                        </details>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Mobile cards */}
        <div className="divide-y divide-slate-100 md:hidden">
          {filteredSongs.map((song) => {
            const selected = selectedIds.includes(
              song.id
            );

            return (
              <div
                key={song.id}
                className={`p-4 ${
                  selected ? "bg-red-50/50" : ""
                }`}
              >
                <div className="flex items-start gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      toggleSelection(song.id)
                    }
                    className="mt-1 shrink-0 text-slate-400"
                  >
                    {selected ? (
                      <CheckCircle2
                        size={18}
                        className="text-emerald-600"
                      />
                    ) : (
                      <Circle size={18} />
                    )}
                  </button>

                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-sm font-bold text-emerald-700">
                    {song.title.trim().charAt(0) || "♪"}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-slate-800">
                          {song.title || "Untitled"}
                        </p>

                        <p className="mt-1 text-xs text-slate-400">
                          {song.category ||
                            "Uncategorized"}
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          openView(song)
                        }
                        className="shrink-0 rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                      >
                        <Eye size={17} />
                      </button>
                    </div>

                    <p className="mt-3 line-clamp-2 text-xs leading-5 text-slate-500">
                      {song.lyrics || "No lyrics"}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-500">
                        <Clock3 size={11} />
                        {formatDate(song)}
                      </span>

                      {song.youtubeUrl ? (
                        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-1 text-[10px] font-medium text-emerald-700">
                          <CheckCircle2 size={11} />
                          Audio
                        </span>
                      ) : (
                        <span className="rounded-md bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-400">
                          No audio
                        </span>
                      )}

                      <button
                        type="button"
                        onClick={() =>
                          openEdit(song)
                        }
                        className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
                      >
                        <Pencil size={13} />
                        Edit
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          deleteSong(song)
                        }
                        disabled={deleting || !!duplicateDeletingId}
                        className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Empty state */}
        {filteredSongs.length === 0 && (
          <div className="flex min-h-80 flex-col items-center justify-center px-6 text-center">
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
              <Music2 size={25} />
            </div>

            <h3 className="font-semibold text-slate-800">
              {songs.length === 0
                ? "No songs yet"
                : "No matching songs"}
            </h3>

            <p className="mt-1 max-w-sm text-sm text-slate-400">
              {songs.length === 0
                ? "Add your first song to start building the Netsir library."
                : "Try changing your search or category filter."}
            </p>

            {songs.length === 0 ? (
              <button
                type="button"
                onClick={openAdd}
                className="mt-5 inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700"
              >
                <Plus size={16} />
                Add First Song
              </button>
            ) : (
              <button
                type="button"
                onClick={clearFilters}
                className="mt-5 text-sm font-medium text-emerald-600 hover:text-emerald-700"
              >
                Clear filters
              </button>
            )}
          </div>
        )}
      </section>

      {/* View modal */}
      {modal === "view" && selectedSong && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-3xl overflow-hidden rounded-2xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4 sm:px-6">
              <div>
                <p className="text-xs font-medium text-emerald-600">
                  Song Details
                </p>

                <h2 className="mt-1 text-lg font-bold text-slate-900">
                  View Song
                </h2>
              </div>

              <button
                type="button"
                onClick={closeModal}
                className="rounded-xl p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X size={20} />
              </button>
            </div>

            <div className="max-h-[calc(90vh-80px)] overflow-y-auto p-5 sm:p-6">
              <div className="mb-6 flex items-start gap-4">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-emerald-50 text-lg font-bold text-emerald-700">
                  {selectedSong.title
                    .trim()
                    .charAt(0) || "♪"}
                </div>

                <div className="min-w-0">
                  <h3 className="break-words text-xl font-bold text-slate-900">
                    {selectedSong.title}
                  </h3>

                  <div className="mt-2 flex flex-wrap gap-2">
                    <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
                      {selectedSong.category ||
                        "Uncategorized"}
                    </span>

                    {selectedSong.youtubeUrl && (
                      <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
                        <CheckCircle2 size={12} />
                        Audio available
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="rounded-2xl border border-slate-200 bg-slate-50 p-5">
                <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Lyrics
                </p>

                <div className="whitespace-pre-wrap text-sm leading-7 text-slate-700">
                  {selectedSong.lyrics}
                </div>
              </div>

              <div className="mt-5 grid gap-4 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-200 p-4">
                  <p className="text-xs font-medium text-slate-400">
                    Added
                  </p>

                  <p className="mt-1 text-sm font-medium text-slate-700">
                    {formatDate(selectedSong)}
                  </p>
                </div>

                <div className="rounded-xl border border-slate-200 p-4">
                  <p className="text-xs font-medium text-slate-400">
                    Firestore ID
                  </p>

                  <p className="mt-1 break-all font-mono text-xs text-slate-600">
                    {selectedSong.id}
                  </p>
                </div>
              </div>

              {selectedSong.youtubeUrl && (
                <a
                  href={selectedSong.youtubeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-700"
                >
                  <ExternalLink size={16} />
                  Open YouTube Audio
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Add/Edit modal */}
      {(modal === "add" || modal === "edit") && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
          <div className="max-h-[92vh] w-full max-w-2xl overflow-hidden rounded-2xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4 sm:px-6">
              <div>
                <p className="text-xs font-medium text-emerald-600">
                  {modal === "add"
                    ? "Create Content"
                    : "Update Content"}
                </p>

                <h2 className="mt-1 text-lg font-bold text-slate-900">
                  {modal === "add"
                    ? "Add New Song"
                    : "Edit Song"}
                </h2>
              </div>

              <button
                type="button"
                onClick={closeModal}
                disabled={saving}
                className="rounded-xl p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
              >
                <X size={20} />
              </button>
            </div>

            <form
              onSubmit={handleSave}
              className="max-h-[calc(92vh-80px)] overflow-y-auto"
            >
              <div className="space-y-5 p-5 sm:p-6">
                {formError && (
                  <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                    <AlertCircle
                      size={18}
                      className="mt-0.5 shrink-0"
                    />

                    <span>{formError}</span>
                  </div>
                )}

                {/* Title */}
                <div>
                  <label className="mb-2 block text-sm font-semibold text-slate-700">
                    Song Title
                  </label>

                  <input
                    type="text"
                    value={title}
                    onChange={(event) =>
                      setTitle(event.target.value)
                    }
                    placeholder="Enter song title"
                    className="h-11 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-50"
                  />
                </div>

                {/* Category */}
                <div>
                  <label className="mb-2 block text-sm font-semibold text-slate-700">
                    Category
                  </label>

                  <div className="relative">
                    <select
                      value={category}
                      onChange={(event) =>
                        setCategory(event.target.value)
                      }
                      className="h-11 w-full appearance-none rounded-xl border border-slate-200 bg-white px-4 pr-10 text-sm text-slate-700 outline-none focus:border-emerald-400 focus:ring-4 focus:ring-emerald-50"
                    >
                      <option value="">
                        Select a category
                      </option>

                      {categoryOptions.map((item) => (
                        <option
                          key={item}
                          value={item}
                        >
                          {item}
                        </option>
                      ))}
                    </select>

                    <ChevronDown
                      size={16}
                      className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400"
                    />
                  </div>

                  {categoryOptions.length === 0 && (
                    <p className="mt-2 text-xs text-amber-600">
                      No categories found. Add a category
                      first.
                    </p>
                  )}
                </div>

                {/* Lyrics */}
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <label className="text-sm font-semibold text-slate-700">
                      Lyrics
                    </label>

                    <span
                      className={`text-xs ${
                        lyrics.trim().length < 30
                          ? "text-amber-600"
                          : "text-emerald-600"
                      }`}
                    >
                      {lyrics.trim().length} characters
                    </span>
                  </div>

                  <textarea
                    value={lyrics}
                    onChange={(event) =>
                      setLyrics(event.target.value)
                    }
                    placeholder="Enter the complete song lyrics..."
                    rows={10}
                    className="w-full resize-y rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm leading-6 text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-50"
                  />

                  <p className="mt-1.5 text-xs text-slate-400">
                    Minimum 30 characters.
                  </p>
                </div>

                {/* YouTube */}
                <div>
                  <label className="mb-2 block text-sm font-semibold text-slate-700">
                    YouTube URL
                    <span className="ml-2 font-normal text-slate-400">
                      Optional
                    </span>
                  </label>

                  <div className="relative">
                    <ExternalLink
                      size={16}
                      className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
                    />

                    <input
                      type="url"
                      value={youtubeUrl}
                      onChange={(event) =>
                        setYoutubeUrl(
                          event.target.value
                        )
                      }
                      placeholder="https://youtube.com/watch?v=..."
                      className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-4 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-50"
                    />
                  </div>
                </div>
              </div>

              {/* Footer */}
              <div className="flex flex-col-reverse gap-3 border-t border-slate-100 bg-slate-50/70 px-5 py-4 sm:flex-row sm:justify-end sm:px-6">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={saving}
                  className="rounded-xl border border-slate-200 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm shadow-emerald-200 hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {saving ? (
                    <>
                      <RefreshCw
                        size={16}
                        className="animate-spin"
                      />
                      Saving...
                    </>
                  ) : (
                    <>
                      <Check size={16} />

                      {modal === "add"
                        ? "Save Song"
                        : "Save Changes"}
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
