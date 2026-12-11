using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Removes duplicate entries from a list of source files. Two items are duplicates when they
    /// point to the same file, even if they are spelled differently (for example "src/a.cs" and
    /// "src/../src/a.cs"). Items that do not exist on disk are skipped with a warning.
    /// </summary>
    public class DeduplicateInputs : Task
    {
        [Required]
        public ITaskItem[] Inputs { get; set; }

        [Output]
        public ITaskItem[] UniqueInputs { get; set; }

        public override bool Execute()
        {
            var seen = new Dictionary<string, ITaskItem>(StringComparer.OrdinalIgnoreCase);
            var order = new List<string>();

            foreach (ITaskItem item in Inputs)
            {
                string fullPath = Path.GetFullPath(item.ItemSpec);
                if (!File.Exists(fullPath))
                {
                    Log.LogWarning("Skipping '{0}' because it does not exist.", item.ItemSpec);
                    continue;
                }

                if (!seen.ContainsKey(fullPath))
                {
                    seen[fullPath] = item;
                    order.Add(fullPath);
                }
            }

            UniqueInputs = order.Select(key => seen[key]).ToArray();
            return !Log.HasLoggedErrors;
        }
    }
}
