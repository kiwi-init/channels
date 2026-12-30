import { keeper } from "~/v2/kept-words"

export interface NewRole {
  text: string
  named: string | null
  as?: string
  saving?: object
}

export const NEW_ROLE = "role"
export const newRoles = keeper<NewRole>()

export async function saveRole(code: string, { text, named, as }: NewRole, name: string, writes: readonly (() => Promise<boolean>)[]): Promise<boolean> {
  const saving = {}
  newRoles.keep(code, NEW_ROLE, { text, named, as: name, saving })
  let begun = as !== undefined
  for (const write of writes) {
    const ok = await write()
    if (newRoles.get(code, NEW_ROLE)?.saving !== saving) return false
    if (!ok) {
      newRoles.keep(code, NEW_ROLE, { text, named, ...(begun ? { as: name } : {}) })
      return false
    }
    begun = true
  }
  newRoles.drop(code, NEW_ROLE)
  return true
}
