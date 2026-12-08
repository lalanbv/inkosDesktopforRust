import type { StateCreator } from "zustand";
import type { ChatStore, CreateActions } from "../../types";

export const createCreateSlice: StateCreator<ChatStore, [], [], CreateActions> = (set) => ({
  bumpBookDataVersion: () => set((s) => ({ bookDataVersion: s.bookDataVersion + 1 })),
  openArtifact: (file, bookId = null) =>
    set({ sidebarView: "artifact", artifactBookId: bookId, artifactFile: file, artifactChapter: null }),
  openChapterArtifact: (chapterNum, bookId = null) =>
    set({ sidebarView: "artifact", artifactBookId: bookId, artifactFile: null, artifactChapter: chapterNum }),
  closeArtifact: () =>
    set({ sidebarView: "panel", artifactBookId: null, artifactFile: null, artifactChapter: null }),
  openProjectArtifact: (path) => set({ projectArtifactPath: path }),
  closeProjectArtifact: () => set({ projectArtifactPath: null }),
  setBookSummary: (summary) => set({ bookSummary: summary }),
  markProposalResolved: (execId, resolution) =>
    set((s) => ({ resolvedProposals: { ...s.resolvedProposals, [execId]: resolution } })),
});
