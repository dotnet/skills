using System;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Turns a display name into a safe identifier, for example "My App 2" into "My_App_2".
    /// </summary>
    public class MakeIdentifier : Task
    {
        [Required]
        public string DisplayName { get; set; }

        [Output]
        public string Identifier { get; set; }

        public override bool Execute()
        {
            char[] chars = DisplayName.Trim().ToCharArray();
            for (int i = 0; i < chars.Length; i++)
            {
                if (!char.IsLetterOrDigit(chars[i]))
                {
                    chars[i] = '_';
                }
            }

            Identifier = chars.Length > 0 && char.IsDigit(chars[0]) ? "_" + new string(chars) : new string(chars);
            return true;
        }
    }
}
