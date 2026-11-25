import Image from "next/image";
import { useTRPC } from "@/trpc/client";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { MessageCard } from "./message-card";
import { MessageForm } from "./message-form";
import { Fragment } from "@/generated/prisma";
import { MessageLoading } from "./MessageLoading";
import {
    computeStatusPollingInterval,
    deriveGenerationState,
    shouldInvalidateMessagesForStatus,
} from "./generation-state";

interface Props {
    projectId: string;
    activeFragment: Fragment | null;
    setActiveFragment: (fragment: Fragment | null) => void;
}

export const MessagesContainer = ({
    projectId,
    activeFragment,
    setActiveFragment
}: Props) => {
    const bottomRef = useRef<HTMLDivElement>(null);
    const trpc = useTRPC();
    const queryClient = useQueryClient();
    const lastAssistantMessageIdRef = useRef<string | null>(null);
    const lastInvalidatedStatusIdRef = useRef<string | null>(null);

    const { data: messages } = useSuspenseQuery(trpc.messages.getMany.queryOptions({
        projectId: projectId,
    }));

    const { isGenerating, isTimedOut } = deriveGenerationState({ messages });

    const { data: latestStatus } = useQuery(
        trpc.messages.getStatus.queryOptions(
            { projectId },
            {
                enabled: isGenerating,
                staleTime: 0,
                refetchInterval: (query) =>
                    computeStatusPollingInterval({
                        isGenerating,
                        latestStatus: query.state.data,
                        messages,
                    }),
            }
        )
    );

    useEffect(() => {
        if (
            shouldInvalidateMessagesForStatus({
                latestStatus,
                messages,
                lastInvalidatedStatusId: lastInvalidatedStatusIdRef.current,
            }) &&
            latestStatus
        ) {
            lastInvalidatedStatusIdRef.current = latestStatus.id;
            void queryClient.invalidateQueries(
                trpc.messages.getMany.queryOptions({ projectId })
            );
        }
    }, [latestStatus, messages, projectId, queryClient, trpc.messages.getMany]);

    useEffect(() => {
        const lastAssitantMessage = messages.findLast(
            (message) => message.role === "ASSISTANT"
        );

        if(
            lastAssitantMessage?.fragments &&
             lastAssitantMessage.id !== lastAssistantMessageIdRef.current
        ) {
            setActiveFragment(lastAssitantMessage.fragments);
            lastAssistantMessageIdRef.current = lastAssitantMessage.id;
        }

    }, [messages, setActiveFragment]);

    useEffect(() => {
        bottomRef.current?.scrollIntoView();
    }, [messages.length, isGenerating, isTimedOut]);

    return (
        <div className="flex flex-col flex-1 min-h-0">
            <div className="flex-1 min-h-0 overflow-y-auto">
                <div className="pt-2 pr-1">
                    {messages.map((message) => (
                        <MessageCard
                            key={message.id}
                            content={message.content}
                            role={message.role}
                            fragment={message.fragments}
                            createdAt={message.createdAt}
                            isActiveFragment={activeFragment?.id === message.fragments?.id}
                            onFragmentClick={() => {
                                if (message.fragments) {
                                    setActiveFragment(message.fragments);
                                }
                            }}
                            type={message.type}
                        />
                    ))}
                    {isGenerating && <MessageLoading />}
                    {isTimedOut && (
                        <div className="flex flex-col group px-2 pb-4 text-muted-foreground">
                            <div className="flex items-center gap-2 pl-2 mb-2">
                                <Image
                                    src="/logo.svg"
                                    alt="Vibe"
                                    width={18}
                                    height={18}
                                    className="shrink-0"
                                />
                                <span className="text-sm font-medium">Vibe</span>
                            </div>
                            <div className="pl-8.5 flex flex-col gap-y-1">
                                <p className="text-sm text-amber-600 dark:text-amber-400">
                                    Generation took longer than expected or was interrupted.
                                </p>
                                <p className="text-xs text-muted-foreground">
                                    You can submit a new prompt below to try again.
                                </p>
                            </div>
                        </div>
                    )}
                    <div ref={bottomRef} />
                </div>
            </div>
            <div className="relative p-3 pt-1">
                <div className="absolute -top-6 left-0 right-0 h-6 bg-gradient-to-b from-transparent to-background/70 pointer-events-none" />
                <MessageForm projectId={projectId} isGenerating={isGenerating} />
            </div>

        </div>
    );
};