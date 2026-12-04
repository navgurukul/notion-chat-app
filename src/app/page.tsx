"use client";

import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useRef, memo } from "react";
import { Send, LogOut, MessageSquare, Bot, User, Loader2, AlertTriangle, X, RefreshCw, CheckCircle, XCircle, Plus, Trash2, Share2, PanelLeftClose, PanelLeftOpen, Square, Pencil, RotateCcw, ThumbsUp, ThumbsDown, Copy, Check, Mic, MicOff, Sun, Moon } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { hasKnowledgeBaseAccess } from "@/lib/shared/access";
import ChatShareDialog from "@/components/ChatShareDialog";
import {
  extractFinalAnswer,
  stripInternalReasoning,
  stripStreamTags,
} from "@/lib/chat/stream-tags";

type SpeechRecognitionResultLike = ArrayLike<{ transcript: string }> & { isFinal: boolean };
type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechRecognitionResultLike> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
};

declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  }
}

interface Message {
  id?: string;
  role: "user" | "bot";
  content: string;
  created_at?: string;
  emotion?: string;
  feedback?: "good" | "bad" | null;
}

const emotionConfig: Record<string, { label: string; adjective: string; emoji: string; classes: string }> = {
  funny: { label: "Playful", adjective: "Playfully", emoji: "✨", classes: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
  happy: { label: "Happy", adjective: "Warmly", emoji: "😊", classes: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20" },
  sad: { label: "Gentle", adjective: "Gently", emoji: "🤝", classes: "bg-indigo-500/10 text-indigo-400 border-indigo-500/20" },
  angry: { label: "Patient", adjective: "Patiently", emoji: "😐", classes: "bg-rose-500/10 text-rose-400 border-rose-500/20" },
  frustrated: { label: "Action-oriented", adjective: "Directly", emoji: "🛠️", classes: "bg-orange-500/10 text-orange-400 border-orange-500/20" },
  curious: { label: "Curious", adjective: "Curiously", emoji: "🔍", classes: "bg-cyan-500/10 text-cyan-400 border-cyan-500/20" },
  neutral: { label: "Professional", adjective: "Professionally", emoji: "😐", classes: "bg-white/5 text-white/50 border-white/10" },
};

function injectEmojiIntoMarkdown(content: string, emoji: string): string {
  if (!content) return content;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;
    
    // Check if the line is a heading (starts with one or more '#' followed by space)
    const headingMatch = line.match(/^(#{1,6}\s+)(.*)/);
    if (headingMatch) {
      lines[i] = `${headingMatch[1]}${emoji} ${headingMatch[2]}`;
      return lines.join("\n");
    }
    
    // Check if the line is a list item (starts with '-', '*', '+', or digit+.)
    const listMatch = line.match(/^(\s*[-*+]\s+)(.*)/) || line.match(/^(\s*\d+\.\s+)(.*)/);
    if (listMatch) {
      lines[i] = `${listMatch[1]}${emoji} ${listMatch[2]}`;
      return lines.join("\n");
    }
    
    // Otherwise, prepend the emoji at the start of the first content line
    lines[i] = `${emoji} ${line}`;
    return lines.join("\n");
  }
  return `${emoji} ${content}`;
}


const SUGGESTED_PROMPTS = [
  "What can you help me with?",
  "Which tasks are currently in progress?",
  "What policies are documented in Notion?",
  "Summarize the latest project updates",
];

type ChatSession = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
};

type ThinkingStatus = "idle" | "retrieving" | "generating";

type ThinkingEntry = {
  summary: string;
  status: ThinkingStatus;
  isStreaming: boolean;
};

type ThinkingByMessage = { [key: number]: ThinkingEntry };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatErrorMessage(status: number, rawText: string | null): string {
  const text = rawText || "";
  const isHtml = /<html|<doctype|<head|<body|<h[1-6]|<title>/i.test(text);
  const isTimeout = status === 504 || /504\s+gateway|gateway\s+time-out|timed\s+out/i.test(text);
  const isBadGateway = status === 502 || /502\s+bad\s+gateway|bad\s+gateway/i.test(text);
  const isServiceUnavailable = status === 503 || /503\s+service|service\s+unavailable/i.test(text);

  if (isTimeout) {
    return "The request timed out. The server took too long to respond. Please try again or rephrase your question.";
  }
  if (isBadGateway) {
    return "The server is temporarily unavailable (Bad Gateway). Please try again in a few moments.";
  }
  if (isServiceUnavailable) {
    return "The service is temporarily unavailable. Please try again in a few moments.";
  }

  if (isHtml) {
    if (status >= 500) {
      return "A server error occurred. Please try again later.";
    }
    return "An unexpected server response was received. Please try again.";
  }

  if (text && text.trim().length > 0 && text.length < 300) {
    return text.trim();
  }

  return "Failed to get response. Please try again.";
}

const ChatInputForm = memo(function ChatInputForm({
  onSubmit,
  isLoading,
  activeSessionId,
  isLoadingChats,
  stopConfirmState,
  onStopClick,
}: {
  onSubmit: (text: string) => void;
  isLoading: boolean;
  activeSessionId: string | null;
  isLoadingChats: boolean;
  stopConfirmState: "idle" | "confirm";
  onStopClick: () => void;
}) {
  const [text, setText] = useState("");
  const [speechSupported, setSpeechSupported] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [speechError, setSpeechError] = useState("");
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const voiceBaseTextRef = useRef("");
  const voiceFinalTextRef = useRef("");

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    const maxHeight = 160;
    textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [text]);

  const stopVoiceInput = () => {
    recognitionRef.current?.stop();
    setIsListening(false);
  };

  useEffect(() => {
    setSpeechSupported(Boolean(window.SpeechRecognition || window.webkitSpeechRecognition));
  }, []);

  useEffect(() => () => recognitionRef.current?.stop(), []);

  const toggleVoiceInput = () => {
    if (isListening) {
      stopVoiceInput();
      return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return;
    const recognition = new SpeechRecognition();
    let receivedTranscript = false;
    let recognitionFailed = false;
    voiceBaseTextRef.current = text;
    voiceFinalTextRef.current = "";
    recognition.lang = "en-IN";
    recognition.interimResults = true;
    recognition.continuous = true;
    recognition.onresult = (event) => {
      let interimText = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) {
          voiceFinalTextRef.current += transcript;
        } else {
          interimText += transcript;
        }
      }
      const transcript = `${voiceFinalTextRef.current}${interimText}`;
      if (transcript.trim()) {
        receivedTranscript = true;
        setSpeechError("");
        const baseText = voiceBaseTextRef.current;
        setText(`${baseText}${baseText && !baseText.endsWith(" ") ? " " : ""}${transcript}`);
      }
    };
    recognition.onerror = (event) => {
      recognitionFailed = true;
      const message = event.error === "not-allowed" || event.error === "service-not-allowed"
        ? "Microphone or speech recognition access was denied. Check your browser permissions."
        : event.error === "audio-capture"
          ? "No microphone was found. Check your microphone connection and permissions."
          : "Voice input failed in this browser. Check microphone access or try another browser.";
      setSpeechError(message);
      setIsListening(false);
    };
    recognition.onend = () => {
      setIsListening(false);
      if (!receivedTranscript && !recognitionFailed) {
        setSpeechError("No transcript was received. Check microphone permission, then try again or use another browser.");
      }
    };
    recognitionRef.current = recognition;
    setSpeechError("");
    setIsListening(true);
    try {
      recognition.start();
    } catch {
      setIsListening(false);
      setSpeechError("Voice input could not start. Please try again.");
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim() || isLoading || !activeSessionId) return;
    const val = text.trim();
    setText("");
    onSubmit(val);
  };

  return (
    <>
    <form onSubmit={handleSubmit} className="max-w-4xl mx-auto relative group">
      <div className={`relative rounded-2xl border bg-white/5 transition-all focus-within:bg-white/[0.07] ${isListening ? "border-red-400/40 shadow-[0_0_0_3px_rgba(248,113,113,0.08)]" : "border-white/10 focus-within:border-blue-500/50"}`}>
      <textarea
        ref={textareaRef}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setSpeechError("");
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey) return;
          e.preventDefault();
          if (isListening) stopVoiceInput();
          else if (text.trim() && !isLoading) e.currentTarget.form?.requestSubmit();
        }}
        disabled={!activeSessionId || isLoadingChats}
        placeholder={isListening ? "Listening… speak now" : activeSessionId ? "Ask anything..." : "Creating chat..."}
        rows={1}
        className="w-full min-h-[54px] max-h-40 resize-none overflow-hidden bg-transparent py-4 pl-4 pr-24 text-base text-white placeholder:text-white/30 focus:outline-none"
      />
      {!isLoading && (
        <button
          type="button"
          onClick={toggleVoiceInput}
          disabled={!speechSupported || !activeSessionId || isLoadingChats}
          className={`absolute right-[52px] bottom-2 p-2.5 rounded-xl transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${isListening ? "bg-red-500/15 text-red-300 hover:bg-red-500/25" : "text-white/55 hover:bg-white/10 hover:text-white"}`}
          title={!speechSupported ? "Voice input isn’t supported in this browser" : isListening ? "Stop recording (Enter)" : "Record a voice message"}
          aria-label={!speechSupported ? "Voice input isn’t supported in this browser" : isListening ? "Stop recording (Enter)" : "Record a voice message"}
        >
          {isListening ? <Square className="w-4 h-4 fill-current" /> : <Mic className="w-5 h-5" />}
        </button>
      )}
      {isLoading ? (
        <button
          type="button"
          onClick={onStopClick}
          className={`absolute right-2 bottom-2.5 p-2 rounded-xl text-white transition-all duration-200 flex items-center justify-center min-h-[36px] ${
            stopConfirmState === "confirm"
              ? "bg-red-700 hover:bg-red-800 px-3 animate-pulse"
              : "bg-red-500 hover:bg-red-600"
          }`}
          title={stopConfirmState === "confirm" ? "Click again to confirm" : "Stop generating"}
        >
          {stopConfirmState === "confirm" ? (
            <span className="text-[10px] font-bold tracking-wider uppercase">Click again</span>
          ) : (
            <Square className="w-5 h-5 fill-current" />
          )}
        </button>
      ) : (
        <button
          type="submit"
          disabled={!text.trim() || !activeSessionId}
          className="absolute right-2 bottom-2.5 p-2 rounded-xl bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50 disabled:hover:bg-blue-600 transition-all font-semibold"
          title="Send message"
        >
          <Send className="w-5 h-5" />
        </button>
      )}
      </div>
    </form>
    <div className="max-w-4xl mx-auto min-h-5 px-2 pt-1 text-xs text-white/55 flex items-center justify-between" aria-live="polite">
      <span>{speechError}</span>
      {isListening && <span className="inline-flex items-center gap-1.5 text-red-300/80"><span className="h-1.5 w-1.5 rounded-full bg-red-400 animate-pulse" />Recording · Enter to stop</span>}
    </div>
    </>
  );
});

export default function ChatPage() {
  const LAST_SYNC_STORAGE_KEY = "notion_last_synced_at";
  const LAST_CHAT_SESSION_KEY = "notion_active_chat_session";
  const { data: realSession, status: realStatus } = useSession();
  const mockEnabled = process.env.NEXT_PUBLIC_MOCK_SESSION === "true";
  const session = mockEnabled ? {
    user: {
      name: "Test User",
      email: "test.user@navgurukul.org",
      image: null
    }
  } : realSession;
  const status = mockEnabled ? "authenticated" : realStatus;
  const router = useRouter();
  const [messages, setMessages] = useState<Message[]>([]);
  const [chatSessions, setChatSessions] = useState<ChatSession[]>([]);
  const [showTodayChatsOnly, setShowTodayChatsOnly] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isLoadingChats, setIsLoadingChats] = useState(false);
  const [chatsReady, setChatsReady] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [thinkingByMessage, setThinkingByMessage] = useState<ThinkingByMessage>({});
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [chatPendingDelete, setChatPendingDelete] = useState<ChatSession | null>(null);
  const [shareSessionId, setShareSessionId] = useState<string | null>(null);
  const [showFullSyncConfirm, setShowFullSyncConfirm] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncMode, setSyncMode] = useState<"incremental" | "full" | null>(null);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const prevMessageCountRef = useRef(0);
  const lastMessageContent = messages[messages.length - 1]?.content;
  const botMessageIndexRef = useRef<number | null>(null);
  const pendingBotMessageIndexRef = useRef<number | null>(null);
  const chatInFlightRef = useRef(false);
  const messagesLoadGenerationRef = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const chatAbortControllerRef = useRef<AbortController | null>(null);
  const chatRequestIdRef = useRef(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  useEffect(() => {
    const savedTheme = window.localStorage.getItem("notion-chat-theme");
    if (savedTheme === "light" || savedTheme === "dark") setTheme(savedTheme);
  }, []);

  const toggleTheme = () => {
    setTheme((current) => {
      const next = current === "dark" ? "light" : "dark";
      window.localStorage.setItem("notion-chat-theme", next);
      return next;
    });
  };
  const [stopConfirmState, setStopConfirmState] = useState<"idle" | "confirm">("idle");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const canManageKnowledgeBase = hasKnowledgeBaseAccess(session);

  const closeSidebarOnMobile = () => {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  };

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  }, []);

  const anyModalOpen = Boolean(chatPendingDelete || showLogoutConfirm || showFullSyncConfirm || shareSessionId);
  useEffect(() => {
    if (!sidebarOpen || anyModalOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && window.innerWidth < 768) setSidebarOpen(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [sidebarOpen, anyModalOpen]);

  useEffect(() => {
    if (status === "unauthenticated") {
      router.push("/login");
    }
  }, [status, router]);

  useEffect(() => {
    if (status !== "authenticated") return;

    const loadInitialData = async () => {
      setIsLoadingChats(true);

      // Load sync status in the background
      const loadSyncStatus = async () => {
        try {
          const syncResponse = await fetch("/api/sync");
          if (syncResponse.ok) {
            const data = await syncResponse.json();
            if (typeof data?.synced_at === "string" && data.synced_at) {
              setLastSyncedAt(data.synced_at);
              localStorage.setItem(LAST_SYNC_STORAGE_KEY, data.synced_at);
            }
          } else {
            const stored = localStorage.getItem(LAST_SYNC_STORAGE_KEY);
            if (stored) setLastSyncedAt(stored);
          }
        } catch (error) {
          console.error("Failed to load sync status:", error);
          const stored = localStorage.getItem(LAST_SYNC_STORAGE_KEY);
          if (stored) setLastSyncedAt(stored);
        }
      };

      loadSyncStatus();

      try {
        const chatsResponse = await fetch("/api/chats");
        if (!chatsResponse.ok) throw new Error("Failed to load chats");
        const chatsData = await chatsResponse.json();
        let sessions: ChatSession[] = Array.isArray(chatsData?.sessions)
          ? (chatsData.sessions as ChatSession[])
          : [];

        if (!sessions.length) {
          const createResponse = await fetch("/api/chats", { method: "POST" });
          if (!createResponse.ok) throw new Error("Failed to create chat");
          const createData = await createResponse.json();
          sessions = createData?.session ? [createData.session as ChatSession] : [];
        }

        setChatSessions(sessions);
        const storedSessionId = localStorage.getItem(LAST_CHAT_SESSION_KEY);
        const restored = storedSessionId
          ? sessions.find((s) => s.id === storedSessionId)
          : undefined;
        setActiveSessionId(restored?.id ?? sessions[0]?.id ?? null);
      } catch (error) {
        console.error("Failed to load initial chat data:", error);
      } finally {
        setIsLoadingChats(false);
        setChatsReady(true);
      }
    };

    loadInitialData();
  }, [status]);

  const syncMessagesFromSession = async (
    sessionId: string
  ) => {
    if (sessionId !== activeSessionIdRef.current) return false;
    const response = await fetch(`/api/chats/${sessionId}/messages`);
    if (!response.ok) return false;
    if (sessionId !== activeSessionIdRef.current) return false;
    const data = await response.json();
    const loadedMessages = Array.isArray(data?.messages) ? data.messages : [];
    const mapped: Message[] = loadedMessages.map((message: Message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      created_at: message.created_at,
      emotion: message.emotion,
      feedback: message.feedback,
    }));

    setMessages((prev) => {
      const merged: Message[] = [];
      const usedDbIds = new Set<string>();
      let dbCursor = 0;

      for (const localMsg of prev) {
        if (localMsg.id) {
          const dbIndex = mapped.findIndex((m) => m.id === localMsg.id);
          const dbMsg = dbIndex >= 0 ? mapped[dbIndex] : null;
          if (dbMsg) {
            const useContent = localMsg.content.length > dbMsg.content.length ? localMsg.content : dbMsg.content;
            const useEmotion = localMsg.emotion || dbMsg.emotion;
            merged.push({
              ...dbMsg,
              content: useContent,
              emotion: useEmotion,
            });
            if (dbMsg.id) {
              usedDbIds.add(dbMsg.id);
              dbCursor = Math.max(dbCursor, dbIndex + 1);
            }
          } else {
            merged.push(localMsg);
          }
          continue;
        }

        let matchingDbIndex = -1;
        for (let i = dbCursor; i < mapped.length; i++) {
          const candidate = mapped[i];
          if (candidate.id && usedDbIds.has(candidate.id)) continue;
          if (candidate.role === localMsg.role) {
            matchingDbIndex = i;
            break;
          }
        }

        if (matchingDbIndex >= 0) {
          const dbMsg = mapped[matchingDbIndex];
          const useContent = localMsg.content.length > dbMsg.content.length ? localMsg.content : dbMsg.content;
          const useEmotion = localMsg.emotion || dbMsg.emotion;
          merged.push({
            ...dbMsg,
            content: useContent,
            emotion: useEmotion,
          });
          if (dbMsg.id) {
            usedDbIds.add(dbMsg.id);
          }
          dbCursor = matchingDbIndex + 1;
        } else {
          merged.push(localMsg);
        }
      }

      for (let i = dbCursor; i < mapped.length; i++) {
        const dbMsg = mapped[i];
        if (dbMsg.id && !usedDbIds.has(dbMsg.id)) {
          merged.push(dbMsg);
          usedDbIds.add(dbMsg.id);
        }
      }

      return merged;
    });

    if (!chatInFlightRef.current) {
      setThinkingByMessage({});
    }
    return mapped.length > 0;
  };

  useEffect(() => {
    if (activeSessionId) {
      localStorage.setItem(LAST_CHAT_SESSION_KEY, activeSessionId);
    }
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeSessionId) {
      if (chatsReady) setMessages([]);
      return;
    }

    const loadGeneration = ++messagesLoadGenerationRef.current;
    const sessionId = activeSessionId;

    const loadSessionMessages = async () => {
      try {
        const response = await fetch(`/api/chats/${sessionId}/messages`);
        if (!response.ok) throw new Error("Failed to load chat messages");
        if (loadGeneration !== messagesLoadGenerationRef.current) return;
        if (chatInFlightRef.current) return;

        const data = await response.json();
        const loadedMessages = Array.isArray(data?.messages) ? data.messages : [];
        setMessages(
          loadedMessages.map((message: Message) => ({
            id: message.id,
            role: message.role,
            content: message.content,
            created_at: message.created_at,
            emotion: message.emotion,
            feedback: message.feedback,
          })),
        );
        setThinkingByMessage({});
      } catch (error) {
        console.error("Failed to load chat messages:", error);
      }
    };

    loadSessionMessages();
  }, [activeSessionId, chatsReady]);

  const handleMessagesScroll = () => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 120;
  };

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    // A new message (sent, received or a chat switch) always jumps to the bottom.
    // While a reply streams, only follow it if the user hasn't scrolled up to read.
    const messageCountChanged = messages.length !== prevMessageCountRef.current;
    prevMessageCountRef.current = messages.length;
    if (!messageCountChanged && !stickToBottomRef.current) return;
    stickToBottomRef.current = true;
    container.scrollTop = container.scrollHeight;
  }, [messages.length, lastMessageContent]);

  const refreshChatSessions = async () => {
    const response = await fetch("/api/chats");
    if (!response.ok) return;
    const data = await response.json();
    if (Array.isArray(data?.sessions)) setChatSessions(data.sessions);
  };

const createNewChat = async () => {
  if (isLoading || isLoadingChats) return;

  setIsLoadingChats(true);

  try {
    const response = await fetch("/api/chats", {
      method: "POST",
    });

    if (!response.ok) {
      throw new Error("Failed to create chat");
    }

    const data = await response.json();

    if (data?.session) {
      setChatSessions((prev) => {
        // Remove existing copy if already present
        const filtered = prev.filter(
          (chat) => chat.id !== data.session.id
        );

        // Put returned chat at top
        return [data.session, ...filtered];
      });

      setActiveSessionId(data.session.id);
      setMessages([]);
      setThinkingByMessage({});
      closeSidebarOnMobile();
    }
  } catch (error) {
    console.error("Failed to create chat:", error);
  } finally {
    setIsLoadingChats(false);
  }
};


  const clearActiveChat = async () => {
    if (!activeSessionId || isLoading) return;
    try {
      const response = await fetch(`/api/chats/${activeSessionId}/messages`, { method: "DELETE" });
      if (!response.ok) throw new Error("Failed to clear chat");
      setMessages([]);
      setThinkingByMessage({});
      await refreshChatSessions();
    } catch (error) {
      console.error("Failed to clear chat:", error);
    }
  };

  const requestDeleteChat = (chat: ChatSession, e: React.MouseEvent) => {
    e.stopPropagation();
    if (isLoadingChats || isLoading) return;
    setChatPendingDelete(chat);
  };

  const confirmDeleteChat = async () => {
    if (!chatPendingDelete || isLoadingChats || isLoading) return;

    const chatId = chatPendingDelete.id;
    setChatPendingDelete(null);
    setIsLoadingChats(true);

    try {
      const response = await fetch(`/api/chats/${chatId}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Failed to delete chat");

      const wasActive = chatId === activeSessionId;
      let sessions = chatSessions.filter((chat) => chat.id !== chatId);

      if (!sessions.length) {
        const createResponse = await fetch("/api/chats", { method: "POST" });
        if (!createResponse.ok) throw new Error("Failed to create chat");
        const createData = await createResponse.json();
        sessions = createData?.session ? [createData.session] : [];
      }

      setChatSessions(sessions);

      if (wasActive) {
        const nextId = sessions[0]?.id ?? null;
        setActiveSessionId(nextId);
        if (!nextId) {
          setMessages([]);
          setThinkingByMessage({});
        }
      }
    } catch (error) {
      console.error("Failed to delete chat:", error);
    } finally {
      setIsLoadingChats(false);
    }
  };

  const setBotMessageAt = (botIndex: number, content: string) => {
    setMessages((prev) => {
      if (!prev[botIndex]) return prev;
      const next = [...prev];
      next[botIndex] = { role: "bot", content };
      return next;
    });
  };

  const clearThinkingAt = (botIndex: number) => {
    setThinkingByMessage((prev) => {
      const entry = prev[botIndex];
      if (!entry) return prev;
      return {
        ...prev,
        [botIndex]: {
          ...entry,
          status: "idle",
          isStreaming: false,
        },
      };
    });
  };

  const stopActiveChat = () => {
    chatAbortControllerRef.current?.abort();
    chatAbortControllerRef.current = null;
    setIsLoading(false);
    chatInFlightRef.current = false;
  };

  const executeChatFlow = async (userMessage: string, customHistory?: Message[], isRegenerate = false) => {
    if (isLoading || !activeSessionId) return;

    const sessionId = activeSessionId;
    const baseMessages = customHistory || messages;
    const newUserMsg: Message = { role: "user", content: userMessage };
    
    let botIndex: number;
    if (isRegenerate) {
      botIndex = baseMessages.length - 1;
      setMessages((prev) => {
        const next = prev.slice(0, botIndex + 1);
        if (next[botIndex]) {
          next[botIndex] = { ...next[botIndex], content: "" };
        }
        return next;
      });
    } else {
      botIndex = baseMessages.length + 1;
      if (customHistory) {
        setMessages([...customHistory, newUserMsg, { role: "bot", content: "" }]);
      } else {
        setMessages((prev) => [...prev, newUserMsg, { role: "bot", content: "" }]);
      }
    }
    pendingBotMessageIndexRef.current = botIndex;

    chatInFlightRef.current = true;
    messagesLoadGenerationRef.current += 1;
    setIsLoading(true);
    botMessageIndexRef.current = botIndex;
    const requestId = ++chatRequestIdRef.current;
    const abortController = new AbortController();
    chatAbortControllerRef.current = abortController;
    setThinkingByMessage((prev) => ({
      ...prev,
      [botIndex]: {
        summary: "",
        status: "retrieving",
        isStreaming: true,
      },
    }));

    try {
      const historyMessages = isRegenerate ? baseMessages.slice(0, -1) : [...baseMessages, newUserMsg];
      const history = historyMessages
        .slice(-8)
        .map((message) => ({
          role: message.role,
          content: message.content.length > 1200 ? `${message.content.slice(0, 1200)}...` : message.content,
        }));
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: userMessage, history, sessionId, isRegenerate }),
        signal: abortController.signal,
      });

      const contentType = response.headers.get("content-type") ?? "";
      const userEmotion = response.headers.get("X-User-Emotion");

      if (contentType.includes("application/json")) {
        const data: unknown = await response.json();
        const answer =
          data &&
          typeof data === "object" &&
          "answer" in data &&
          typeof (data as { answer: unknown }).answer === "string"
            ? (data as { answer: string }).answer
            : null;
        const errorText =
          data &&
          typeof data === "object" &&
          "error" in data &&
          typeof (data as { error: unknown }).error === "string"
            ? (data as { error: string }).error
            : null;
        const emotion =
          data &&
          typeof data === "object" &&
          "emotion" in data &&
          typeof (data as { emotion: unknown }).emotion === "string"
            ? (data as { emotion: string }).emotion
            : null;

        if (answer !== null) {
          setBotMessageAt(botIndex, answer);
          if (emotion) {
            setMessages((prev) => {
              const next = [...prev];
              if (next[botIndex - 1]) next[botIndex - 1].emotion = emotion;
              if (next[botIndex]) next[botIndex].emotion = emotion;
              return next;
            });
          }
          clearThinkingAt(botIndex);
          await syncMessagesFromSession(sessionId);
          refreshChatSessions().catch((error) => console.error("Failed to refresh chats:", error));
          return;
        }

        if (!response.ok) {
          const safeMsg = formatErrorMessage(response.status, errorText || answer);
          setBotMessageAt(botIndex, safeMsg);
          clearThinkingAt(botIndex);
          return;
        }

        throw new Error("Invalid chat response");
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        const safeMsg = formatErrorMessage(response.status, errText);
        setBotMessageAt(botIndex, safeMsg);
        clearThinkingAt(botIndex);
        return;
      }

      if (userEmotion) {
        setMessages((prev) => {
          const next = [...prev];
          if (next[botIndex - 1]) next[botIndex - 1].emotion = userEmotion;
          if (next[botIndex]) next[botIndex].emotion = userEmotion;
          return next;
        });
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error("Response stream unavailable");
      const decoder = new TextDecoder();

      let rawStream = "";
      let hasReceivedChunk = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        if (!hasReceivedChunk) {
          hasReceivedChunk = true;
          setThinkingByMessage((prev) => {
            const entry = prev[botIndex];
            if (!entry || entry.status !== "retrieving") return prev;
            return {
              ...prev,
              [botIndex]: {
                ...entry,
                status: "generating",
              },
            };
          });
        }

        const chunk = decoder.decode(value, { stream: true });
        rawStream += chunk;
        const display = stripInternalReasoning(stripStreamTags(rawStream));
        setBotMessageAt(botIndex, display);
      }

      rawStream += decoder.decode();
      let answerText = extractFinalAnswer(rawStream);
      if (/<html|<doctype|<head|<body|<h[1-6]|<title>/i.test(answerText) || /504\s+gateway/i.test(answerText)) {
        answerText = formatErrorMessage(504, answerText);
      }
      setBotMessageAt(botIndex, answerText);
      clearThinkingAt(botIndex);

      await syncMessagesFromSession(sessionId);
      refreshChatSessions().catch((error) => console.error("Failed to refresh chats:", error));

    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setBotMessageAt(botIndex, "Failed to connect to the server. Please check your connection or try again.");
      }
      clearThinkingAt(botIndex);
    } finally {
      if (chatRequestIdRef.current === requestId) {
        chatAbortControllerRef.current = null;
        setIsLoading(false);
        chatInFlightRef.current = false;
        botMessageIndexRef.current = null;
        pendingBotMessageIndexRef.current = null;
        if (sessionId) {
          await syncMessagesFromSession(sessionId);
        }
      }
      clearThinkingAt(botIndex);
    }
  };

  const handleSend = async (userMessageText: string) => {
    if (!userMessageText.trim() || isLoading || !activeSessionId) return;
    await executeChatFlow(userMessageText.trim());
  };

  const handleStopClick = () => {
    if (stopConfirmState === "idle") {
      setStopConfirmState("confirm");
      setTimeout(() => {
        setStopConfirmState("idle");
      }, 3000);
    } else {
      stopActiveChat();
      setStopConfirmState("idle");
    }
  };

  const handleEditMessage = async (messageId: string, newContent: string) => {
    const trimmed = newContent.trim();
    if (isLoading || !activeSessionId || !trimmed) return;
    setEditingMessageId(null);

    const normalizedMessageId = String(messageId || "").trim();
    if (!normalizedMessageId) return;

    const targetIdx = messages.findIndex(
      (m, i) => (m.id && m.id === normalizedMessageId) || `user-${i}` === normalizedMessageId
    );
    if (targetIdx === -1) return;

    const targetMsg = messages[targetIdx];
    if (targetMsg?.id) {
      try {
        const response = await fetch(`/api/chats/${activeSessionId}/messages?messageId=${encodeURIComponent(targetMsg.id)}`, {
          method: "DELETE",
        });
        if (!response.ok) {
          const errorText = await response.text().catch(() => "");
          throw new Error(errorText || "Failed to delete message history");
        }
      } catch (error) {
        console.error("Failed to edit message:", error);
        return;
      }
    }

    const historyUpToEdited = messages.slice(0, targetIdx);
    await executeChatFlow(trimmed, historyUpToEdited);
  };

  const handleRegenerate = async (botIndex: number) => {
    if (isLoading || !activeSessionId || botIndex < 1) return;

    const botMessage = messages[botIndex];
    const userMessage = messages[botIndex - 1];
    if (botMessage?.role !== "bot" || userMessage?.role !== "user") return;

    try {
      if (botMessage.id) {
        const response = await fetch(`/api/chats/${activeSessionId}/messages?messageId=${encodeURIComponent(botMessage.id)}`, {
          method: "DELETE",
        });
        if (!response.ok) throw new Error("Failed to delete message for regeneration");
      }

      await executeChatFlow(userMessage.content, messages.slice(0, botIndex + 1), true);
    } catch (error) {
      console.error("Failed to regenerate response:", error);
    }
  };

  const handleFeedback = async (targetMsg: Message, feedback: "good" | "bad" | null, idx: number) => {
    let messageId = targetMsg.id;

    setMessages((prev) =>
      prev.map((msg, i) => (i === idx || (messageId && msg.id === messageId) ? { ...msg, feedback } : msg))
    );

    if (!activeSessionId) return;

    if (!messageId) {
      await syncMessagesFromSession(activeSessionId);
      setMessages((latestMessages) => {
        const found = latestMessages[idx];
        if (found?.id) {
          fetch(`/api/chats/${activeSessionId}/messages`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ messageId: found.id, feedback }),
          }).catch((err) => console.error("Error setting feedback:", err));
        }
        return latestMessages;
      });
      return;
    }

    try {
      const response = await fetch(`/api/chats/${activeSessionId}/messages`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId, feedback }),
      });

      if (!response.ok) {
        throw new Error("Failed to save feedback");
      }
    } catch (error) {
      console.error("Error setting feedback:", error);
    }
  };

  const handleCopy = (identifier: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedMessageId(identifier);
    setTimeout(() => {
      setCopiedMessageId(null);
    }, 2000);
  };

  const handleLogout = async () => {
    setThinkingByMessage({});
    localStorage.removeItem(LAST_SYNC_STORAGE_KEY);
    localStorage.removeItem(LAST_CHAT_SESSION_KEY);
    await signOut({ callbackUrl: "/login" });
  };

  const runSync = async (mode: "incremental" | "full") => {
    if (isSyncing) return;
    setIsSyncing(true);
    setSyncMode(mode);
    setSyncStatus("idle");

    const params =
      mode === "full"
        ? "force=true&refreshContent=true&embed=true"
        : "embed=true";

    try {
      const response = await fetch(`/api/sync?${params}`, { method: "POST" });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Failed to sync");
      }

      if (typeof data?.synced_at === "string" && data.synced_at) {
        setLastSyncedAt(data.synced_at);
        localStorage.setItem(LAST_SYNC_STORAGE_KEY, data.synced_at);
      }

      setSyncStatus("success");
      setTimeout(() => setSyncStatus("idle"), 5000);
    } catch (error) {
      console.error("Sync error:", error);
      setSyncStatus("error");
      setTimeout(() => setSyncStatus("idle"), 5000);
    } finally {
      setIsSyncing(false);
      setSyncMode(null);
    }
  };

  const handleIncrementalSync = () => runSync("incremental");

  const handleFullSync = () => {
    setShowFullSyncConfirm(false);
    runSync("full");
  };

  const parseSyncTimestamp = (value: string) => {
    const trimmed = value.trim();
    if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
      return new Date(trimmed).getTime();
    }
    if (trimmed.includes("T")) {
      return new Date(trimmed).getTime();
    }
    return new Date(trimmed.replace(" ", "T") + "Z").getTime();
  };

  const formatRelativeSyncTime = (isoTime: string | null) => {
    if (!isoTime) return "No sync recorded yet";
    const syncTime = parseSyncTimestamp(isoTime);
    if (!Number.isFinite(syncTime)) return "Unknown sync time";

    const diffMs = Math.max(0, Date.now() - syncTime);
    const diffSec = Math.floor(diffMs / 1000);
    const diffMins = Math.floor(diffMs / 60000);

    if (diffSec < 60) return diffSec < 15 ? "just now" : `${diffSec} sec ago`;
    if (diffMins < 60) return `${diffMins} min ago`;

    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours} hour${diffHours === 1 ? "" : "s"} ago`;

    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays} day${diffDays === 1 ? "" : "s"} ago`;
  };

  const formatAbsoluteSyncTime = (isoTime: string | null) => {
    if (!isoTime) return "No sync recorded yet";
    const syncTime = parseSyncTimestamp(isoTime);
    if (!Number.isFinite(syncTime)) return "Unknown sync time";

    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(syncTime));
  };

  const formatSyncDisplay = (isoTime: string | null) => {
    if (!isoTime) return "No sync recorded yet";
    const absolute = formatAbsoluteSyncTime(isoTime);
    const relative = formatRelativeSyncTime(isoTime);
    if (absolute === "Unknown sync time") return absolute;
    return `${absolute} (${relative})`;
  };

  if (status === "loading") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#0a0a0a] text-white">
        <Loader2 className="animate-spin h-10 w-10 text-blue-500" />
      </div>
    );
  }

  if (!session) return null;

  const today = new Date();
  // "Today" means chats with activity today. DB timestamps are UTC without an
  // offset, so parse them as UTC before comparing with the local date.
  const todayChats = chatSessions.filter((chat) => {
    const lastActive = new Date(parseSyncTimestamp(chat.updated_at || chat.created_at));
    return lastActive.getFullYear() === today.getFullYear()
      && lastActive.getMonth() === today.getMonth()
      && lastActive.getDate() === today.getDate();
  });
  const visibleChats = showTodayChatsOnly ? todayChats : chatSessions;

  return (
    <div className={`chat-theme-root flex h-dvh overflow-hidden relative ${theme === "light" ? "light-theme" : "bg-[#0a0a0a] text-white"}`}>
      {/* Mobile backdrop overlay for sidebar */}
      {sidebarOpen && (
        <div
          className="md:hidden fixed inset-0 bg-black/60 backdrop-blur-sm z-30 transition-opacity"
          onClick={() => setSidebarOpen(false)}
          role="presentation"
        />
      )}

      {/* Full sync confirmation */}
      {showFullSyncConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setShowFullSyncConfirm(false)}
            role="presentation"
          />
          <div className="bg-[#1a1a1a] border border-white/10 p-6 sm:p-8 rounded-2xl max-w-sm w-full relative z-10 shadow-2xl animate-in zoom-in-95 duration-200">
            <div className="flex items-center gap-3 text-amber-400 mb-4">
              <AlertTriangle className="w-6 h-6" />
              <h3 className="text-xl font-bold">Full rebuild?</h3>
            </div>
            <p className="text-white/60 text-sm mb-8 leading-relaxed">
              This re-syncs every Notion page from Notion and rebuilds embeddings.
              It can take many hours. For routine updates use{" "}
              <span className="text-white/80">Sync changes</span> (also embeds when enabled in server .env).
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowFullSyncConfirm(false)}
                className="flex-1 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-white font-medium transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleFullSync}
                className="flex-1 px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-medium transition-colors"
              >
                Rebuild all
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete chat confirmation */}
      {chatPendingDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setChatPendingDelete(null)}
            role="presentation"
          />
          <div className="bg-[#1a1a1a] border border-white/10 p-6 sm:p-8 rounded-2xl max-w-sm w-full relative z-10 shadow-2xl animate-in zoom-in-95 duration-200">
            <div className="flex justify-between items-start mb-4">
              <div className="p-3 rounded-full bg-red-500/20 text-red-500">
                <Trash2 className="w-6 h-6" />
              </div>
              <button
                type="button"
                onClick={() => setChatPendingDelete(null)}
                className="text-white/40 hover:text-white transition-colors"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <h3 className="text-xl font-bold mb-2">Delete this chat?</h3>
            <p className="text-white/60 text-sm mb-2 leading-relaxed">
              <span className="text-white/90 font-medium">
                {chatPendingDelete.title || "New Chat"}
              </span>{" "}
              and all its messages will be permanently removed.
            </p>
            <p className="text-white/40 text-xs mb-6">This cannot be undone.</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setChatPendingDelete(null)}
                disabled={isLoadingChats}
                className="flex-1 py-3 px-4 rounded-xl border border-white/10 hover:bg-white/5 transition-colors font-medium disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmDeleteChat}
                disabled={isLoadingChats}
                className="flex-1 py-3 px-4 rounded-xl bg-red-500 hover:bg-red-600 transition-all font-medium active:scale-[0.98] disabled:opacity-50"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Logout Confirmation Modal */}
      {showLogoutConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setShowLogoutConfirm(false)} />
          <div className="bg-[#1a1a1a] border border-white/10 p-6 sm:p-8 rounded-2xl max-w-sm w-full relative z-10 shadow-2xl animate-in zoom-in-95 duration-200">
            <div className="flex justify-between items-start mb-4">
              <div className="p-3 rounded-full bg-red-500/20 text-red-500">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <button onClick={() => setShowLogoutConfirm(false)} className="text-white/40 hover:text-white transition-colors">
                <X className="w-5 h-5" />
              </button>
            </div>
            <h3 className="text-xl font-bold mb-2">Sign out?</h3>
            <p className="text-white/60 text-sm mb-6 leading-relaxed">
              You&apos;ll be signed out. Your chats are saved and will be here when you sign back in.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowLogoutConfirm(false)}
                className="flex-1 py-3 px-4 rounded-xl border border-white/10 hover:bg-white/5 transition-colors font-medium"
              >
                Cancel
              </button>
              <button
                onClick={handleLogout}
                className="flex-1 py-3 px-4 rounded-xl bg-red-500 hover:bg-red-600 transition-all font-medium active:scale-[0.98]"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sidebar */}
      <aside
        inert={!sidebarOpen}
        className={`${sidebarOpen ? "translate-x-0 md:ml-0" : "-translate-x-full md:translate-x-0 md:-ml-80"} w-80 max-w-[85vw] fixed md:relative inset-y-0 left-0 z-40 md:z-auto shrink-0 overflow-hidden transition-[margin,transform] duration-300 ease-in-out bg-[#121212] md:bg-white/5 border-r border-white/10 backdrop-blur-xl flex flex-col`}
      >
        <div className="p-6 border-b border-white/10">
          {/* Sidebar brand header */}
          <div className="flex items-center gap-3 mb-6">
            <div className="p-2 rounded-lg bg-blue-600">
              <MessageSquare className="w-6 h-6" />
            </div>
            <h1 className="min-w-0 flex-1 truncate text-xl font-bold tracking-tight">NG Notion chatbot</h1>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="p-2 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition-colors"
              title="Close sidebar"
              aria-label="Close sidebar"
            >
              <PanelLeftClose className="w-5 h-5" />
            </button>
          </div>

          {canManageKnowledgeBase && (
            <div className="mt-4 rounded-xl border border-white/10 bg-white/5 p-3 space-y-3">
                <button
                  type="button"
                  onClick={handleIncrementalSync}
                  disabled={isSyncing}
                  title="Sync updated Notion pages"
                  className={`w-full flex items-center gap-3 rounded-lg px-3 py-2.5 transition-all disabled:opacity-60 ${
                    isSyncing
                      ? "bg-white/5 text-white/70"
                      : syncStatus === "success"
                        ? "bg-green-500/10 text-green-400"
                        : syncStatus === "error"
                          ? "bg-red-500/10 text-red-400"
                          : "hover:bg-white/[0.08] text-white/80 hover:text-white"
                  }`}
                >
                  {isSyncing ? (
                    <RefreshCw className="w-4 h-4 shrink-0 animate-spin text-blue-500" />
                  ) : syncStatus === "success" ? (
                    <CheckCircle className="w-4 h-4 shrink-0" />
                  ) : syncStatus === "error" ? (
                    <XCircle className="w-4 h-4 shrink-0" />
                  ) : (
                    <RefreshCw className="w-4 h-4 shrink-0" />
                  )}
                  <span className="flex-1 text-left text-sm font-semibold">
                    {isSyncing
                      ? syncMode === "full"
                        ? "Full rebuild..."
                        : "Syncing..."
                      : syncStatus === "success"
                        ? "Synced"
                        : syncStatus === "error"
                          ? "Sync failed"
                          : "Sync Notion"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowFullSyncConfirm(true)}
                  disabled={isSyncing}
                  className="mt-1.5 w-full text-left px-1 text-[10px] text-white/35 hover:text-amber-400/90 disabled:opacity-30 transition-colors"
                >
                  Full rebuild (all pages)…
                </button>
                <div className="px-1 pt-1">
                  <p className="text-[10px] font-medium text-white/45">Last synced</p>
                  <p className="mt-0.5 text-[11px] text-white/65 truncate">
                    {formatSyncDisplay(lastSyncedAt)}
                  </p>
                </div>
            </div>
          )}
        </div>

        <div className="flex-1 p-4 overflow-y-auto">
          <button
            onClick={createNewChat}
            disabled={isLoadingChats || isLoading}
            className="w-full mb-3 p-3 rounded-xl border border-white/10 bg-white/5 hover:bg-white/[0.08] text-white/80 hover:text-white transition-colors flex items-center justify-center gap-2 text-sm font-semibold disabled:opacity-50"
          >
            <Plus className="w-4 h-4" />
            New Chat
          </button>

          {/* Recent chats header with an All / Today filter */}
          <div className="flex items-center justify-between mb-3 px-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-white/50">Recent Chats</span>
            <div role="group" aria-label="Filter chats" className="flex rounded-lg border border-white/10 p-0.5 text-xs font-medium">
              {([["All", false], ["Today", true]] as const).map(([label, todayOnly]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => setShowTodayChatsOnly(todayOnly)}
                  aria-pressed={showTodayChatsOnly === todayOnly}
                  className={`rounded-md px-2.5 py-1 transition-colors ${
                    showTodayChatsOnly === todayOnly ? "bg-white/10 text-white" : "text-white/50 hover:text-white"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2 mb-6">
            {visibleChats.map((chat) => (
              <div
                key={chat.id}
                className={`group flex items-center gap-1 rounded-lg border transition-colors ${
                  activeSessionId === chat.id
                    ? "bg-blue-600/20 border-blue-500/30"
                    : "bg-white/5 border-transparent hover:bg-white/[0.08]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    stopActiveChat();
                    setMessages([]);
                    setThinkingByMessage({});
                    setActiveSessionId(chat.id);
                    closeSidebarOnMobile();
                  }}
                  className={`flex-1 min-w-0 text-left px-3 py-2 text-sm truncate transition-colors ${
                    activeSessionId === chat.id ? "text-blue-200" : "text-white/55 group-hover:text-white"
                  }`}
                >
                  {chat.title || "New Chat"}
                </button>
                <button
                  type="button"
                  onClick={(e) => requestDeleteChat(chat, e)}
                  disabled={isLoadingChats || isLoading}
                  className="shrink-0 p-2.5 md:p-2 mr-1 rounded-md text-white/30 hover:text-red-400 hover:bg-red-500/10 opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 transition-all disabled:opacity-40"
                  title="Delete chat"
                  aria-label={`Delete ${chat.title || "chat"}`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
            {!visibleChats.length && (
              <p className="text-xs text-white/35 px-2">{showTodayChatsOnly ? "No chats today." : "No chats yet."}</p>
            )}
          </div>
        </div>

        <div className="mt-auto p-4 border-t border-white/10 space-y-3">
          <div className="flex items-center gap-3 p-3 rounded-xl bg-white/5 border border-white/10">
            {session.user?.image ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={session.user.image} alt="User" className="w-10 h-10 rounded-full" />
            ) : (
              <div className="w-10 h-10 rounded-full bg-blue-600 flex items-center justify-center font-bold">
                {session.user?.name?.[0]}
              </div>
            )}
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium truncate">{session.user?.name}</p>
              <p className="text-xs text-white/45 truncate">{session.user?.email}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowLogoutConfirm(true)}
            className={`w-full p-3 rounded-xl flex items-center justify-center gap-2 border transition-colors font-medium text-sm ${
              theme === "light"
                ? "border-red-200 bg-red-50 text-red-700 hover:bg-red-100 hover:text-red-800"
                : "border-red-500/20 bg-red-500/10 text-red-300 hover:bg-red-500/20 hover:text-red-200"
            }`}
          >
            <LogOut className="w-4 h-4" />
            Log out
          </button>
        </div>
      </aside>

      {/* Main Chat Area */}
      <main className="flex-1 flex flex-col relative text-white min-w-0">
        {/* Header — toggle open button shown here only when sidebar is closed */}
        <header className="h-16 border-b border-white/10 flex items-center gap-2 px-3 sm:gap-3 sm:px-4 bg-[#0a0a0a]/50 backdrop-blur-md z-10">
          {!sidebarOpen && (
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="p-2 rounded-lg text-white/50 hover:text-white hover:bg-white/10 transition-colors shrink-0"
              title="Open sidebar"
              aria-label="Open sidebar"
            >
              <PanelLeftOpen className="w-5 h-5" />
            </button>
          )}
          <h2 className="min-w-0 flex-1 truncate text-lg font-medium">Chat Assistant</h2>
          {!sidebarOpen && (
            <button
              type="button"
              onClick={createNewChat}
              disabled={isLoadingChats || isLoading}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/10 bg-white/5 px-2.5 sm:px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-50`}
              title="New Chat"
              aria-label="New Chat"
            >
              <Plus className="h-4 w-4" />
              <span className="hidden sm:inline">New Chat</span>
            </button>
          )}
          {activeSessionId && messages.length > 0 && (
            <button
              type="button"
              onClick={() => setShareSessionId(activeSessionId)}
              className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-white/10 bg-transparent px-2.5 sm:px-3 py-2 text-sm font-medium text-white/75 transition-colors hover:bg-white/10 hover:text-white"
              title="Share chat"
              aria-label="Share chat"
            >
              <Share2 className="h-4 w-4" />
              <span className="hidden sm:inline">Share</span>
            </button>
          )}
          <button
            type="button"
            onClick={toggleTheme}
            className={`p-2 rounded-lg text-white/50 hover:text-white hover:bg-white/10 transition-colors shrink-0 theme-toggle`}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          >
            {theme === "light" ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
          </button>
        </header>

        {/* Messages */}
        <div
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
          className="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6 md:space-y-8 antialiased"
        >
          {!chatsReady || isLoadingChats ? (
            <div className="h-full flex flex-col items-center justify-center text-center">
              <Loader2 className="h-8 w-8 animate-spin text-blue-500" />
              <p className="mt-4 text-sm text-white/40">Loading chat...</p>
            </div>
          ) : messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-xl mx-auto px-4">
              <div className="p-6 rounded-3xl bg-blue-600/10 mb-6">
                <Bot className="w-12 h-12 text-blue-500" />
              </div>
              <h3 className="text-2xl font-bold mb-2">How can I help you?</h3>
              <p className="text-white/60">
                Ask me anything about the content in your Notion database. I can summarize, find details, and answer specific questions.
              </p>
              <div className="mt-6 grid w-full gap-2 sm:grid-cols-2">
                {SUGGESTED_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => handleSend(prompt)}
                    disabled={!activeSessionId || isLoading}
                    className="rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-left text-sm text-white/75 transition-colors hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg, idx) => {
              const isPendingBot =
                isLoading &&
                msg.role === "bot" &&
                !msg.content.trim() &&
                idx === messages.length - 1;
              if (msg.role === "bot" && !msg.content.trim() && !isPendingBot) {
                return null;
              }
              const thinkingEntry = thinkingByMessage[idx];
              const showThinking =
                msg.role === "bot" &&
                Boolean(thinkingEntry) &&
                Boolean(thinkingEntry?.isStreaming) &&
                !msg.content.trim();
              const thinkingLabel =
                thinkingEntry?.status === "retrieving"
                  ? "Searching Notion..."
                  : "Generating answer...";
              const responseTimestamp = msg.role === "bot" && msg.created_at
                ? new Date(
                    /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(msg.created_at)
                      ? msg.created_at.replace(" ", "T")
                      : `${msg.created_at.replace(" ", "T")}Z`,
                  ).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })
                : null;

              return (
                <div key={idx} className="mx-auto w-full max-w-4xl space-y-2 group/msg">
                  <div
                    className={`flex w-full ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                  >
                    {msg.role === "user" && (editingMessageId === msg.id || editingMessageId === `user-${idx}`) ? (
                      <div className="flex-1 max-w-[90%] sm:max-w-[80%] p-3.5 sm:p-4 rounded-2xl bg-white/10 border border-white/10 rounded-tr-none space-y-3">
                        <textarea
                          value={editingText}
                          onChange={(e) => setEditingText(e.target.value)}
                          className="w-full p-3 rounded-xl bg-white/5 border border-white/20 focus:outline-none focus:border-blue-500 text-base sm:text-sm text-white resize-none"
                          rows={3}
                        />
                        <div className="flex gap-2 justify-end">
                          <button
                            type="button"
                            onClick={() => setEditingMessageId(null)}
                            className="px-3 py-1.5 rounded-lg border border-white/10 hover:bg-white/5 text-xs font-semibold text-white/70 transition-colors"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => handleEditMessage(msg.id || `user-${idx}`, editingText)}
                            className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white transition-colors"
                          >
                            Save & Submit
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className={`relative min-w-0 max-w-[94%] sm:max-w-[86%] lg:max-w-[80%] flex flex-col ${msg.role === "user" ? "items-end" : "items-start"}`}>
                        <div className={`min-w-0 max-w-full p-3.5 sm:p-4 rounded-2xl shadow-sm ${msg.role === "user"
                          ? "bg-white/10 border border-white/10 rounded-tr-none"
                          : "bg-blue-600/10 border border-blue-500/10 rounded-tl-none"
                          }`}>
                          {showThinking && thinkingEntry ? (
                            <div className={`${msg.content.trim() ? "mb-4" : ""} inline-flex items-center gap-2 rounded-full border border-blue-500/25 bg-blue-500/10 px-3 py-2 text-xs font-medium text-blue-100/80`}>
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
                              <span>{thinkingLabel}</span>
                            </div>
                          ) : !msg.content.trim() && isPendingBot ? (
                            <div className="inline-flex items-center gap-2 px-1 py-0.5 text-xs text-blue-300/80">
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
                              <span>Generating answer...</span>
                            </div>
                          ) : null}
                          {msg.content.trim() ? (
                            <div className="chat-answer min-w-0 max-w-full text-sm leading-7 text-slate-200 prose prose-invert prose-sm max-w-none prose-p:my-2.5 prose-p:leading-7 prose-headings:font-semibold prose-headings:tracking-tight prose-headings:text-white prose-headings:mt-5 prose-headings:mb-2 prose-h1:text-lg prose-h2:text-base prose-h3:text-sm prose-h4:text-sm prose-ul:my-3 prose-ol:my-3 prose-li:my-1.5 prose-li:marker:text-slate-500 prose-strong:text-white prose-a:text-slate-200 prose-a:underline prose-a:decoration-white/40 prose-a:underline-offset-2 prose-blockquote:border-slate-500 prose-blockquote:bg-white/[0.03] prose-blockquote:rounded-r-lg prose-blockquote:py-1 prose-blockquote:text-slate-300 prose-table:text-sm prose-th:border prose-th:border-white/15 prose-th:bg-white/5 prose-th:px-3 prose-th:py-2 prose-th:text-left prose-td:border prose-td:border-white/10 prose-td:px-3 prose-td:py-2 prose-pre:max-w-full prose-pre:overflow-x-auto prose-pre:rounded-xl prose-pre:bg-slate-950/70 prose-pre:border prose-pre:border-white/10 prose-code:text-slate-200 prose-code:before:content-none prose-code:after:content-none">
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={{
                                  a: ({ href, children }) => (
                                    <a href={href} target="_blank" rel="noopener noreferrer">
                                      {children}
                                    </a>
                                  ),
                                  table: ({ children }) => (
                                    <div className="my-4 max-w-full overflow-x-auto rounded-xl border border-white/10">
                                      <table className="m-0 w-full">{children}</table>
                                    </div>
                                  ),
                                }}
                              >
                                {msg.role === "bot" && msg.emotion && msg.emotion !== "neutral" && emotionConfig[msg.emotion]?.emoji
                                  ? injectEmojiIntoMarkdown(msg.content, emotionConfig[msg.emotion].emoji)
                                  : msg.content}
                              </ReactMarkdown>
                            </div>
                          ) : null}
                        </div>

                        {/* Action buttons for user query */}
                        {msg.role === "user" && (
                          <div className="flex items-center gap-1.5 mt-1 px-1 justify-end">
                            {/* Copy user query */}
                            <button
                              type="button"
                              onClick={() => handleCopy(msg.id || `user-${idx}`, msg.content)}
                              className="p-2.5 sm:p-1.5 rounded-lg text-white/45 hover:text-white hover:bg-white/10 transition-colors relative group"
                            >
                              {copiedMessageId === (msg.id || `user-${idx}`) ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded bg-[#1a1a1a] border border-white/10 px-2 py-1 text-[10px] text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity whitespace-nowrap z-50 shadow-lg">
                                {copiedMessageId === (msg.id || `user-${idx}`) ? "Copied!" : "Copy query"}
                              </span>
                            </button>

                            {/* Edit user query */}
                            {!isLoading && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingMessageId(msg.id || `user-${idx}`);
                                  setEditingText(msg.content);
                                }}
                                className="p-2.5 sm:p-1.5 rounded-lg text-white/45 hover:text-white hover:bg-white/10 transition-colors relative group"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                                <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded bg-[#1a1a1a] border border-white/10 px-2 py-1 text-[10px] text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity whitespace-nowrap z-50 shadow-lg">
                                  Edit query
                                </span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Action buttons for bot response */}
                  {msg.role === "bot" && msg.content.trim() && !(isLoading && idx === messages.length - 1) && (
                    <div className="flex items-center gap-1.5 mt-1 px-1">
                      {/* Copy response */}
                      <button
                        type="button"
                        onClick={() => handleCopy(msg.id || `bot-${idx}`, msg.content)}
                        className="p-2.5 sm:p-1.5 rounded-lg text-white/45 hover:text-white hover:bg-white/10 transition-colors relative group"
                      >
                        {copiedMessageId === (msg.id || `bot-${idx}`) ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded bg-[#1a1a1a] border border-white/10 px-2 py-1 text-[10px] text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity whitespace-nowrap z-50 shadow-lg">
                          {copiedMessageId === (msg.id || `bot-${idx}`) ? "Copied!" : "Copy response"}
                        </span>
                      </button>

                      {/* Thumbs up (Good response) */}
                      <button
                        type="button"
                        onClick={() => handleFeedback(msg, msg.feedback === "good" ? null : "good", idx)}
                        className={`p-2.5 sm:p-1.5 rounded-lg transition-colors relative group ${
                          msg.feedback === "good"
                            ? "text-emerald-400 bg-emerald-500/10"
                            : "text-white/45 hover:text-white hover:bg-white/10"
                        }`}
                      >
                        <ThumbsUp className="w-3.5 h-3.5" />
                        <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded bg-[#1a1a1a] border border-white/10 px-2 py-1 text-[10px] text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity whitespace-nowrap z-50 shadow-lg">
                          Good response
                        </span>
                      </button>

                      {/* Thumbs down (Bad response) */}
                      <button
                        type="button"
                        onClick={() => handleFeedback(msg, msg.feedback === "bad" ? null : "bad", idx)}
                        className={`p-2.5 sm:p-1.5 rounded-lg transition-colors relative group ${
                          msg.feedback === "bad"
                            ? "text-rose-400 bg-rose-500/10"
                            : "text-white/45 hover:text-white hover:bg-white/10"
                        }`}
                      >
                        <ThumbsDown className="w-3.5 h-3.5" />
                        <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded bg-[#1a1a1a] border border-white/10 px-2 py-1 text-[10px] text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity whitespace-nowrap z-50 shadow-lg">
                          Bad response
                        </span>
                      </button>

                      {/* Regenerate this response */}
                      {!isLoading && messages[idx - 1]?.role === "user" && (
                        <button
                          type="button"
                          onClick={() => handleRegenerate(idx)}
                          className="p-2.5 sm:p-1.5 rounded-lg text-white/45 hover:text-white hover:bg-white/10 transition-colors relative group"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded bg-[#1a1a1a] border border-white/10 px-2 py-1 text-[10px] text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity whitespace-nowrap z-50 shadow-lg">
                            Regenerate response
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                  {responseTimestamp && msg.content.trim() && (
                    <p className="mt-1 px-1 text-[11px] text-white/40">{responseTimestamp}</p>
                  )}
                </div>
              );
            })
          )}
          {isLoading && messages[messages.length - 1]?.role === "user" && (
            <div className="mx-auto flex w-full max-w-4xl justify-start">
              <div className="p-3.5 sm:p-4 rounded-2xl bg-blue-600/10 border border-blue-500/10 rounded-tl-none">
                <div className="flex gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce [animation-delay:-0.3s]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce [animation-delay:-0.15s]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Input Area */}
        <div className="p-3 sm:p-4 md:p-6 lg:p-8">
          <ChatInputForm
            onSubmit={handleSend}
            isLoading={isLoading}
            activeSessionId={activeSessionId}
            isLoadingChats={isLoadingChats}
            stopConfirmState={stopConfirmState}
            onStopClick={handleStopClick}
          />
          <p className="mx-auto mt-3 w-full max-w-4xl px-2 text-center text-xs leading-relaxed text-white/55">
            Notion Chatbot can make mistakes. Check important info.
          </p>
        </div>
      </main>
      <ChatShareDialog
        sessionId={shareSessionId}
        isOpen={shareSessionId !== null}
        onClose={() => setShareSessionId(null)}
      />
    </div>
  );
}
