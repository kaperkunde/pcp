"use client"

import { useRouter } from "next/navigation"
import { useActionState, useState, useTransition } from "react"

import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { SkillFields } from "@/components/skill-fields"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { Button } from "@kaperkunde/ui/button"
import { Card } from "@kaperkunde/ui/card"
import { Input, Select, Textarea } from "@kaperkunde/ui/input"
import { Field, Label } from "@kaperkunde/ui/label"
import { ListSection } from "@kaperkunde/ui/list"
import {
  deleteSkillAction,
  deleteSkillFileAction,
  saveSkillFileAction,
  setSkillAccessAction,
  updateSkillAction,
  type SkillActionResult,
} from "@/lib/actions/skills"
import {
  MAX_SKILL_CHARS,
  MAX_SKILL_FILE_CHARS,
  MAX_SKILL_FILE_PATH,
  MAX_SKILL_FILES,
} from "@/lib/core/constants"
import type { SkillVisibility } from "@/lib/core/skills"

const IDLE: SkillActionResult = { status: "idle" }

/** A skill's own fields, saved as its next version. */
export function SkillEditForm({
  skill,
}: {
  skill: {
    id: string
    name: string
    description: string
    tools: string[]
    body: string
  }
}) {
  const [state, action] = useActionState(updateSkillAction, IDLE)

  return (
    <ListSection title="The skill">
      <Card>
        <form action={action} className="flex flex-col gap-5">
          <input type="hidden" name="id" value={skill.id} />
          <SkillFields idPrefix="skill" skill={skill} />
          <FormError error={state.status === "error" ? state.error : null} />
          <FormNote message={state.status === "ok" ? state.message : null} />
          <div className="flex justify-end">
            <SubmitButton pendingText="Saving…">Save</SubmitButton>
          </div>
        </form>
      </Card>
    </ListSection>
  )
}

/**
 * The reference files a skill carries, each saved or deleted on its own,
 * and one more to add while there is room. Each change is a new version.
 */
export function SkillFiles({
  skillId,
  files,
}: {
  skillId: string
  files: Array<{ path: string; text: string }>
}) {
  return (
    <ListSection
      title="Files"
      description={`Reference text the skill points to, read by an assistant when a step needs it. Never run. At most ${MAX_SKILL_FILES}, of ${MAX_SKILL_FILE_CHARS.toLocaleString("en")} characters each, and ${MAX_SKILL_CHARS.toLocaleString("en")} with the steps.`}
    >
      {files.map((file) => (
        <SkillFileForm key={file.path} skillId={skillId} file={file} />
      ))}
      {files.length < MAX_SKILL_FILES ? (
        <SkillFileForm skillId={skillId} file={null} />
      ) : null}
    </ListSection>
  )
}

function SkillFileForm({
  skillId,
  file,
}: {
  skillId: string
  file: { path: string; text: string } | null
}) {
  const [state, action] = useActionState(saveSkillFileAction, IDLE)
  const [removed, setRemoved] = useState<SkillActionResult>(IDLE)
  const [pending, startTransition] = useTransition()
  const id = file ? `file-${file.path.replace(/[^a-z0-9]/gi, "-")}` : "new-file"

  function remove() {
    if (!file || !window.confirm(`Delete the file ${file.path}?`)) {
      return
    }

    startTransition(async () => {
      setRemoved(await deleteSkillFileAction(skillId, file.path))
    })
  }

  return (
    <Card>
      <form action={action} className="flex flex-col gap-4">
        <input type="hidden" name="id" value={skillId} />
        {file ? (
          <input type="hidden" name="previousPath" value={file.path} />
        ) : null}
        <Field
          label={file ? "Path" : "Add a file"}
          htmlFor={`${id}-path`}
          hint={
            file ? undefined : "Its path inside the skill, like reference.md."
          }
        >
          <Input
            id={`${id}-path`}
            name="path"
            required
            maxLength={MAX_SKILL_FILE_PATH}
            defaultValue={file?.path}
            placeholder="reference.md"
            className="font-mono text-[13px]"
          />
        </Field>
        <Field label="Text" htmlFor={`${id}-text`}>
          <Textarea
            id={`${id}-text`}
            name="text"
            required
            maxLength={MAX_SKILL_FILE_CHARS}
            defaultValue={file?.text}
            className="min-h-32 font-mono text-[13px]"
          />
        </Field>
        <FormError
          error={
            state.status === "error"
              ? state.error
              : removed.status === "error"
                ? removed.error
                : null
          }
        />
        <FormNote message={state.status === "ok" ? state.message : null} />
        <div className="flex flex-wrap justify-end gap-2">
          {file ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={pending}
              onClick={remove}
            >
              Delete file
            </Button>
          ) : null}
          <SubmitButton variant="secondary" size="sm" pendingText="Saving…">
            {file ? "Save file" : "Add file"}
          </SubmitButton>
        </div>
      </form>
    </Card>
  )
}

/** Deleting the skill: last on its page, as red text. */
export function SkillDelete({
  skillId,
  name,
}: {
  skillId: string
  name: string
}) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const router = useRouter()

  function remove() {
    if (
      !window.confirm(
        `Delete the skill ${name}? No assistant will see it any more.`,
      )
    ) {
      return
    }

    startTransition(async () => {
      const result = await deleteSkillAction(skillId)

      if (result.status === "error") {
        setError(result.error)
      } else {
        router.push("/skills")
      }
    })
  }

  return (
    <div className="flex flex-col items-center gap-1 pt-2 text-center">
      <Button
        type="button"
        variant="destructive"
        disabled={pending}
        onClick={remove}
      >
        Delete skill
      </Button>
      <p className="text-[13px] text-muted-foreground">
        No assistant sees it any more, and its files go with it.
      </p>
      <FormError error={error} />
    </div>
  )
}

type Keeper = { id: string; name: string }

/**
 * Who a skill is for: every assistant that sees all skills, a group whose
 * assistants see and change it, or one assistant alone.
 */
export function SkillAccessForm({
  skill,
  groups,
  tokens,
}: {
  skill: {
    id: string
    name: string
    visibility: SkillVisibility
    tokenId: string | null
    groupId: string | null
  }
  groups: Keeper[]
  tokens: Keeper[]
}) {
  const now =
    skill.visibility === "shared"
      ? "all"
      : skill.visibility === "group"
        ? skill.groupId && `group:${skill.groupId}`
        : skill.tokenId
  const [access, setAccess] = useState(now ?? "")
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const group = groups.find((item) => `group:${item.id}` === access)
  const token = tokens.find((item) => item.id === access)

  function save() {
    const what = group
      ? `Give the skill ${skill.name} to the group ${group.name}? Every assistant in it sees it and may change or delete it without asking you; no other assistant sees it.`
      : token
        ? `Give the skill ${skill.name} to ${token.name} alone? It may change or delete it without asking you; no other assistant sees it.`
        : `Share the skill ${skill.name}? Every assistant that sees all skills will follow it as your procedure.`

    if (!window.confirm(what)) {
      return
    }

    startTransition(async () => {
      const result = await setSkillAccessAction(skill.id, access)

      setError(result.status === "error" ? result.error : null)
    })
  }

  return (
    <ListSection
      title="Who it is for"
      description="A group or an assistant that keeps a skill changes it without asking you. A shared one changes only after you agree."
    >
      <Card className="gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Label className="sr-only" htmlFor="skill-access">
            Who the skill is for
          </Label>
          <Select
            id="skill-access"
            className="h-9 w-auto max-w-full"
            value={access}
            onChange={(event) => setAccess(event.target.value)}
          >
            {now ? null : <option value="">No assistant</option>}
            <option value="all">All assistants (shared)</option>
            {groups.map((item) => (
              <option key={item.id} value={`group:${item.id}`}>
                The group {item.name}
              </option>
            ))}
            {tokens.map((item) => (
              <option key={item.id} value={item.id}>
                Only {item.name}
              </option>
            ))}
          </Select>
          <Button
            type="button"
            variant="secondary"
            disabled={pending || access === (now ?? "")}
            onClick={save}
          >
            Give access
          </Button>
        </div>
        <FormError error={error} />
      </Card>
    </ListSection>
  )
}
