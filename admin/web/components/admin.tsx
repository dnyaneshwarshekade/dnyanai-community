'use client';
import { createContext, useContext } from 'react';

export const TABS = {
  live: 'Live', agents: 'Agents', teams: 'Team Office', studio: 'Automation Studio', engines: 'AI Engines', media: 'Media library', brain: 'Dnyanbrain', tasks: 'Tasks', providers: 'Providers', access: 'Access',
  services: 'Services & logs', config: 'Config', avatar: 'Avatar lab',
} as const;
export type Tab = keyof typeof TABS;

export const SUBS: Record<Tab, string> = {
  live: 'What the agents are working on right now, and what is queued.',
  teams: 'Trace tasks, agents and department activity across the office.',
  media: 'Read, transcribe and compare project evidence across documents, images, audio and video.',
  studio: 'Manage schedules, WhatsApp, what the assistant is told, notifications and system jobs. Build workflows and review runs.',
  engines: 'Plan read-only checks, verify the evidence and compare results with a reviewed baseline.',
  agents: 'Every agent: what it is doing, what it accesses and connects to, what it asks you and what it returned.',
  brain: 'What dnyanbrain has learned: every memory as a neuron in a 3D brain, grouped into topics, how it is fed and what it recalls for each request.',
  tasks: 'My open Asana tasks and which one to take first.',
  providers: 'Which AI provider and model each task uses, fallback chains and cooldowns, context handoffs between models, and a switch for live chats.',

  access: 'Who can send prompts, and with which role.',
  services: 'systemd services behind the bridge, live logs, the audit trail and task history.',
  config: 'Raw bridge config with validation and backups.',

  avatar: 'The 3D Dnyan AI avatar: every angle, emotion and idle activity.',
};

export type AdminCtx = {
  state: any;                       // last /api/state
  loadState: () => Promise<any>;    // refresh it (also updates the health pill)
  auto: boolean;                    // auto refresh on?
  setDirty: (d: boolean) => void;   // unsaved edits on this page
  isDirty: () => boolean;
  go: (t: Tab) => void;
};
export const Admin = createContext<AdminCtx>(null as any);
export const useAdmin = () => useContext(Admin);
