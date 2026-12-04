import { useCallback } from 'react';
import * as storageService from '../services/storage';
import type { UserSettings } from '../types/battleTypes';

export interface UseUserSettingsReturn {
  getUserSettings: () => UserSettings;
  saveGameMode: (enabled: boolean) => void;
}

export const useUserSettings = (): UseUserSettingsReturn => {
  const getUserSettings = useCallback((): UserSettings => {
    return storageService.getUserSettings();
  }, []);

  const saveGameMode = useCallback((enabled: boolean): void => {
    storageService.saveGameMode(enabled);
  }, []);

  return {
    getUserSettings,
    saveGameMode,
  };
};
