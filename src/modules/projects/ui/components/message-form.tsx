import { z } from "zod";
import { toast } from "sonner";
import { useState, useRef } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import TextareaAutosize from "react-textarea-autosize";
import { ArrowUpIcon, Loader2Icon } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { cn } from "@/lib/utils";
import { useTRPC } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { FormField, Form } from "@/components/ui/form";
import { Usage } from "./usage";
import { useRouter } from "next/navigation";

interface Props {
    projectId: string;
    isGenerating?: boolean;
}

const formSchema = z.object({
    value: z.string()
    .min(1, {message : "Value is required "})
    .max(1000, { message: "Valuse is too long"})
})

export const MessageForm = ({ projectId, isGenerating = false }: Props) => {
    const queryClient = useQueryClient();
    const trpc = useTRPC();
    const router = useRouter();
    const isSubmittingRef = useRef(false);

    const { data: usage } = useQuery(trpc.usage.status.queryOptions());

    const form = useForm<z.infer<typeof formSchema>>({
        resolver: zodResolver(formSchema),
        defaultValues: {
            value: "",
        },
        mode: "onChange",
    }); 

    const createMessage = useMutation(trpc.messages.create.mutationOptions({
        onSuccess: async () => {
            form.reset();
            await Promise.all([
                queryClient.invalidateQueries(
                    trpc.messages.getMany.queryOptions({ projectId }),
                ),
                queryClient.invalidateQueries(
                    trpc.usage.status.queryOptions(),
                ),
            ]);
        },
        onError: (error) => {
            toast.error(error.message)

            if(error.data?.code === "TOO_MANY_REQUESTS") {
                router.push("/pricing");
            }
        }
    }))


    const onSubmit = async (values: z.infer<typeof formSchema>) => {
        if (isSubmittingRef.current || isBlocked) {
            return;
        }
        isSubmittingRef.current = true;
        try {
            await createMessage.mutateAsync({
                value: values.value,
                projectId,
            });
        } finally {
            isSubmittingRef.current = false;
        }
    };

    const [isFocused, setIsFocused] = useState(false);
    const isPending = createMessage.isPending;
    const isBlocked = isPending || isGenerating;
    const isButtonDisabled = isBlocked || !form.formState.isValid;
    const showUsage = !!usage; // This can be a prop or state to control the usage display
    
    

    
    return (
        <Form {...form}>
            {showUsage && (
                <Usage
                points = {usage.remainingPoints}
                msBeforeExpire={usage.msBeforeNext}
                />
            )}
            <form
            onSubmit={form.handleSubmit(onSubmit)}
            className={cn(
                "relative border p-4 pt-1 rounded-xl bg-sidebar dark:bg-sidebar transition",
                isFocused && "shadow-md",
                showUsage && "rounded-t-none",
            )}
            >
            <FormField
            control={form.control}
            name= "value"
            render={({ field }) => (
                <TextareaAutosize
                    {...field}
                    disabled={isBlocked}
                    placeholder={
                        isGenerating
                            ? "AI is generating your website..."
                            : "Type your message here..."
                    }
                    className="pt-4 resize-none border-none w-full outline-none bg-transparent"
                    onFocus={() => setIsFocused(true)}
                    onBlur={() => setIsFocused(false)}
                    minRows={2}
                    maxRows={8}
                    onKeyDown={(e) => {
                        if(e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            if (!isBlocked && form.formState.isValid) {
                                form.handleSubmit(onSubmit)(e);
                            }
                        }
                    }}
                />
            )}
            />
            <div className="flex gap-x-2 items-end justify-between pt-2">
                <div className="text-[10px] text-muted-foreground font-mono">
                    <kbd className="ml-auto pointer-events-none inline-flex h-5 select-none items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground">
                        <span>&#8984;</span>Enter
                    </kbd>
                    &nbsp;to Submit

                </div>
                <Button
                disabled={isButtonDisabled}
                className={cn(
                    "size-8 rounded-full",
                    isButtonDisabled && "bg-muted-foreground border"
                )}
                >
                    {isPending ?(
                        <Loader2Icon className="size-4 animate-spin" />
                    ):(
                    <ArrowUpIcon />
                    )}
                </Button>
            </div>

            </form>
        </Form>
    )
}