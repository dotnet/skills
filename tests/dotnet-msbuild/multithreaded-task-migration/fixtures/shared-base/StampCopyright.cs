using Microsoft.Build.Framework;

namespace Contoso.Build.Tasks
{
    public class StampCopyright : StampTaskBase
    {
        [Required]
        public string Owner { get; set; }

        protected override string Fill(string template) => template.Replace("$OWNER$", Owner);
    }
}
