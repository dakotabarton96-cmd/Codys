import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React, { useState, useEffect } from 'react';
import Sidebar from './components/Sidebar';
import ChatArea from './components/ChatArea';
import GhostLock from './components/GhostLock';
import { INITIAL_CONTACTS } from './constants';
import { encryptMessage, decryptMessage } from './services/cryptoService';
import { ghostCloud } from './services/cloudService';
import { getAiResponse, recoverMessages } from './services/geminiService';
const SESSIONS_STORAGE_KEY = 'GHOSTCHAT_SESSIONS_V1';
const App = () => {
    const [contacts] = useState(INITIAL_CONTACTS);
    const [activeContactId, setActiveContactId] = useState(null);
    const [sessions, setSessions] = useState({});
    const [isInitialized, setIsInitialized] = useState(false);
    const [cloudStatus, setCloudStatus] = useState('connected');
    const [installPrompt, setInstallPrompt] = useState(null);
    const [location, setLocation] = useState();
    useEffect(() => {
        const handleBeforeInstallPrompt = (e) => {
            e.preventDefault();
            setInstallPrompt(e);
        };
        window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
        return () => window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    }, []);
    useEffect(() => {
        if ('geolocation' in navigator) {
            navigator.geolocation.getCurrentPosition((pos) => setLocation({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }), (err) => console.warn("Location access denied", err));
        }
    }, []);
    const handleInstall = async () => {
        if (!installPrompt)
            return;
        installPrompt.prompt();
        const { outcome } = await installPrompt.userChoice;
        if (outcome === 'accepted')
            setInstallPrompt(null);
    };
    useEffect(() => {
        const init = async () => {
            try {
                const saved = localStorage.getItem(SESSIONS_STORAGE_KEY);
                if (!saved) {
                    // First launch: Restore last messages from contacts as initial state
                    const initialSessions = {};
                    for (const contact of INITIAL_CONTACTS) {
                        if (contact.lastMessage) {
                            initialSessions[contact.id] = [{
                                    id: `init-${contact.id}`,
                                    senderId: contact.id,
                                    text: contact.lastMessage,
                                    timestamp: Date.now() - 3600000,
                                    isEncrypted: false,
                                    status: 'delivered'
                                }];
                        }
                    }
                    setSessions(initialSessions);
                    setIsInitialized(true);
                    return;
                }
                const rawSessions = JSON.parse(saved);
                const decrypted = {};
                for (const cid of Object.keys(rawSessions)) {
                    decrypted[cid] = await Promise.all(rawSessions[cid].map(async (msg) => {
                        if (msg.isEncrypted && msg.ciphertext) {
                            const text = await decryptMessage(msg.ciphertext, cid);
                            return { ...msg, text };
                        }
                        return msg;
                    }));
                }
                setSessions(decrypted);
                setIsInitialized(true);
            }
            catch (e) {
                console.error("Init failed", e);
                setIsInitialized(true);
            }
        };
        init();
    }, []);
    useEffect(() => {
        if (!isInitialized)
            return;
        const storage = Object.keys(sessions).reduce((acc, cid) => {
            acc[cid] = sessions[cid].map(m => ({ ...m, text: m.isEncrypted ? '[SECURE]' : m.text }));
            return acc;
        }, {});
        localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(storage));
    }, [sessions, isInitialized]);
    useEffect(() => {
        if (!isInitialized)
            return;
        const poll = async () => {
            if (!activeContactId)
                return;
            const currentMessages = sessions[activeContactId] || [];
            const lastTs = currentMessages.length > 0 ? currentMessages[currentMessages.length - 1].timestamp : 0;
            const newCloudMsgs = await ghostCloud.pullMessages(activeContactId, lastTs);
            if (newCloudMsgs.length > 0) {
                setSessions(prev => ({
                    ...prev,
                    [activeContactId]: [...(prev[activeContactId] || []), ...newCloudMsgs]
                }));
            }
        };
        const interval = setInterval(poll, 4000);
        return () => clearInterval(interval);
    }, [isInitialized, activeContactId, sessions]);
    const handleDeepScan = async () => {
        if (!activeContactId) {
            alert("Please select a frequency (contact) to scan.");
            return;
        }
        const contact = contacts.find(c => c.id === activeContactId);
        if (!contact)
            return;
        setCloudStatus('scanning');
        const restoredFragments = await recoverMessages(contact.name);
        const restoredMessages = restoredFragments.map((f, i) => ({
            id: `restored-${Date.now()}-${i}`,
            senderId: f.senderId === 'me' ? 'me' : activeContactId,
            text: f.text || "",
            timestamp: Date.now() - (1000 * 60 * 60 * 24 * (i + 1)), // Mock past timestamps
            isAiGenerated: false,
            isEncrypted: false,
            status: 'delivered'
        }));
        // Sort messages by timestamp after adding restored ones
        setSessions(prev => {
            const existing = prev[activeContactId] || [];
            const combined = [...existing, ...restoredMessages].sort((a, b) => a.timestamp - b.timestamp);
            return { ...prev, [activeContactId]: combined };
        });
        setCloudStatus('connected');
    };
    const handleReaction = async (messageId, emoji) => {
        if (!activeContactId)
            return;
        setSessions(prev => {
            const chat = prev[activeContactId] || [];
            const updatedChat = chat.map(m => {
                if (m.id === messageId) {
                    const reactions = { ...(m.reactions || {}) };
                    const userList = reactions[emoji] || [];
                    if (userList.includes('me')) {
                        reactions[emoji] = userList.filter(u => u !== 'me');
                        if (reactions[emoji].length === 0)
                            delete reactions[emoji];
                    }
                    else {
                        reactions[emoji] = [...userList, 'me'];
                    }
                    const updatedMsg = { ...m, reactions };
                    ghostCloud.pushMessage(activeContactId, updatedMsg);
                    return updatedMsg;
                }
                return m;
            });
            return { ...prev, [activeContactId]: updatedChat };
        });
    };
    const handleSendMessage = async (text, isAi = false, links = []) => {
        if (!activeContactId)
            return;
        const msgId = Math.random().toString(36).substr(2, 9);
        const ciphertext = await encryptMessage(text, activeContactId);
        const newMessage = {
            id: msgId,
            senderId: isAi ? activeContactId : 'me',
            text,
            ciphertext,
            timestamp: Date.now(),
            isAiGenerated: isAi,
            isEncrypted: true,
            status: 'sending',
            reactions: {},
            groundingLinks: links
        };
        setSessions(prev => ({
            ...prev,
            [activeContactId]: [...(prev[activeContactId] || []), newMessage]
        }));
        setCloudStatus('syncing');
        const success = await ghostCloud.pushMessage(activeContactId, newMessage);
        if (success) {
            setSessions(prev => ({
                ...prev,
                [activeContactId]: prev[activeContactId].map(m => m.id === msgId ? { ...m, status: 'sent' } : m)
            }));
            setCloudStatus('connected');
            if (isAi) {
                setTimeout(() => {
                    setSessions(prev => ({
                        ...prev,
                        [activeContactId]: prev[activeContactId].map(m => m.id === msgId ? { ...m, status: 'delivered' } : m)
                    }));
                }, 500);
            }
        }
        if (!isAi && activeContactId === 'ai-ghost') {
            const history = (sessions['ai-ghost'] || []).map(m => ({
                role: m.senderId === 'me' ? 'user' : 'model',
                parts: [{ text: m.text }]
            }));
            const aiResponseData = await getAiResponse(text, history, location);
            handleSendMessage(aiResponseData.text, true, aiResponseData.links);
        }
    };
    const [ghostMode, setGhostMode] = useState(false);
    const [isLockOpen, setIsLockOpen] = useState(false);
    const activeContact = contacts.find(c => c.id === activeContactId) || null;
    const activeMessages = activeContactId ? sessions[activeContactId] || [] : [];
    return (_jsxs("div", { className: "flex h-screen w-full bg-zinc-950 text-zinc-100 overflow-hidden font-sans", children: [_jsx(Sidebar, { contacts: contacts, activeContactId: activeContactId, onSelectContact: setActiveContactId, ghostMode: ghostMode, onToggleGhostMode: () => ghostMode ? setGhostMode(false) : setIsLockOpen(true), onClearHistory: () => confirm("Wipe local storage and all history packets?") && (setSessions({}), localStorage.removeItem(SESSIONS_STORAGE_KEY)), onImportHistory: () => { }, showInstallButton: !!installPrompt, onInstall: handleInstall, cloudStatus: cloudStatus, onDeepScan: handleDeepScan }), _jsxs("main", { className: "flex-1 h-full relative", children: [_jsx(ChatArea, { contact: activeContact, messages: activeMessages, onSendMessage: handleSendMessage, onReact: handleReaction }), (cloudStatus === 'syncing' || cloudStatus === 'scanning') && (_jsx("div", { className: "absolute top-0 left-0 w-full h-0.5 bg-indigo-600/30 overflow-hidden z-50", children: _jsx("div", { className: `h-full ${cloudStatus === 'scanning' ? 'bg-purple-500' : 'bg-indigo-500'} animate-[loading_1s_infinite]`, style: { width: '40%' } }) }))] }), _jsx(GhostLock, { isOpen: isLockOpen, onClose: () => setIsLockOpen(false), onSuccess: () => setGhostMode(true) }), _jsx("style", { children: `
        @keyframes loading {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(300%); }
        }
      ` })] }));
};
export default App;
