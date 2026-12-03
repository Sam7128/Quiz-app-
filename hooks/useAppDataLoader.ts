import React, { useState, useCallback, useEffect, useRef } from 'react';
import { AppAction, Question, BankMetadata } from '../types';
import { getCurrentBankId, setCurrentBankId } from '../services/storage';
import { IStorageRepository } from '../services/repository';

interface UseAppDataLoaderProps {
    repository: IStorageRepository;
    dispatch: React.Dispatch<AppAction>;
    refreshBanksData: () => Promise<BankMetadata[]>;
    editingBankId: string | null;
    loading: boolean;
}

export const useAppDataLoader = ({
    repository,
    dispatch,
    refreshBanksData,
    editingBankId,
    loading
}: UseAppDataLoaderProps) => {
    const [editingQuestions, setEditingQuestions] = useState<Question[]>([]);
    const [editingQuestionsBankId, setEditingQuestionsBankId] = useState<string | null>(null);
    const [isEditingQuestionsLoading, setIsEditingQuestionsLoading] = useState(false);
    const editingLoadVersionRef = useRef(0);

    // Initialization: Auth & Initial Banks
    useEffect(() => {
        if (loading) return;

        const init = async () => {
            const loadedBanks = await refreshBanksData();

            // Set initial selection if empty
            let defaultId = getCurrentBankId();
            if (!defaultId || !loadedBanks.find(b => b.id === defaultId)) {
                defaultId = loadedBanks.length > 0 ? loadedBanks[0].id : null;
            }

            if (defaultId) {
                dispatch({ type: 'set_editing_bank_id', editingBankId: defaultId });
                setCurrentBankId(defaultId);
            }
        };

        void init();
    }, [loading, refreshBanksData, dispatch]);

    const loadEditingQuestions = useCallback(async () => {
        const version = ++editingLoadVersionRef.current;
        if (!editingBankId) {
            setEditingQuestions([]);
            setEditingQuestionsBankId(null);
            setIsEditingQuestionsLoading(false);
            return;
        }
        setIsEditingQuestionsLoading(true);
        try {
            const questions = await repository.getQuestions(editingBankId);
            if (version !== editingLoadVersionRef.current) return;
            setEditingQuestions(questions);
            setEditingQuestionsBankId(editingBankId);
        } catch (error) {
            console.error('Failed to load editing questions', error);
            if (version !== editingLoadVersionRef.current) return;
            setEditingQuestions([]);
            setEditingQuestionsBankId(null);
        } finally {
            if (version === editingLoadVersionRef.current) {
                setIsEditingQuestionsLoading(false);
            }
        }
    }, [editingBankId, repository]);

    useEffect(() => {
        void loadEditingQuestions();
    }, [loadEditingQuestions]);

    return { editingQuestions, editingQuestionsBankId, isEditingQuestionsLoading };
};
